package ios

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"huahuo.dev/harness/runner/protocol"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxWDAResultBytes = 8 << 20
	maxWDARecords     = 3
)

var wdaStoreMu sync.Mutex

type wdaFailure struct {
	ID           string                      `json:"id"`
	Started      time.Time                   `json:"startedAt"`
	Finished     time.Time                   `json:"finishedAt"`
	Device       string                      `json:"deviceId"`
	IOSVersion   string                      `json:"iosVersion,omitempty"`
	Bundle       string                      `json:"bundleId"`
	PID          int                         `json:"xcodebuildPid"`
	ExitCode     int                         `json:"xcodebuildExitCode"`
	Result       string                      `json:"xcresult"`
	Export       string                      `json:"diagnosticsExport"`
	Signals      []string                    `json:"observedSignals"`
	NativeErrors []string                    `json:"nativeErrors,omitempty"`
	Timeline     []protocol.DiagnosticMoment `json:"timeline,omitempty"`
}

type wdaFailureError struct {
	cause  error
	record wdaFailure
}

func (e *wdaFailureError) WDATimeline() []protocol.DiagnosticMoment {
	return slices.Clone(e.record.Timeline)
}

func (e *wdaFailureError) Unwrap() error { return e.cause }

func (e *wdaFailureError) WDANativeErrors() []string { return slices.Clone(e.record.NativeErrors) }

func (e *wdaFailureError) Error() string {
	if e.record.ID == "" {
		return fmt.Sprintf("%v（未能保存本机诊断记录）", e.cause)
	}
	return fmt.Sprintf("%v（本机诊断编号 %s）", e.cause, e.record.ID)
}

func (e *wdaFailureError) WDADiagnostic() (id string, signals []string) {
	return e.record.ID, slices.Clone(e.record.Signals)
}

// Cloud reports receive only these observations. The private xcresult retains the
// original timestamps and the distinction between the Xcode and runner logs.
var handshakeMarkers = []struct{ signal, text string }{
	{"testmanager-connected", "successfully connected to testmanagerd"},
	{"proxy-listening", "listening for proxy connection request from the test bundle"},
	{"runner-started", "running tests..."},
	{"proxy-handled", "handling proxy channel request from test runner"},
	{"channel-refused", "peer refused channel request for \"dtxproxy:xctestdriverinterface:xctestmanager_ideinterface\""},
	{"ide-disconnected", "exiting due to ide disconnection"},
	{"exit-74", earlyXCTestExit},
}

func observeHandshake(text []byte, observed map[string]bool) {
	lower := bytes.ToLower(text)
	for _, marker := range handshakeMarkers {
		if bytes.Contains(lower, []byte(marker.text)) {
			observed[marker.signal] = true
		}
	}
}

func boundedWDAArchive(path string) bool {
	var size int64
	entries := 0
	root, err := os.Lstat(path)
	if err != nil || !root.IsDir() {
		return false
	}
	err = filepath.WalkDir(path, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		entries++
		if entries > 2048 || (!d.IsDir() && !d.Type().IsRegular()) {
			return errors.New("unexpected xcresult layout")
		}
		if !d.IsDir() {
			info, err := d.Info()
			if err != nil {
				return err
			}
			size += info.Size()
			if size > maxWDAResultBytes {
				return errors.New("xcresult exceeds retention budget")
			}
		}
		return nil
	})
	return err == nil
}

func mergeNativeErrors(existing, extra []string) []string {
	for _, code := range extra {
		if len(existing) >= 4 {
			break
		}
		if !slices.Contains(existing, code) {
			existing = append(existing, code)
		}
	}
	return existing
}

// The Xcode session logs prefix records with local HH:mm:ss.SSS. Only
// timestamps that fall inside this launch can be attributed to the attempt.
func archiveMoments(data []byte, started, finished time.Time, times map[string]int64) {
	start := started.Local()
	for line := range bytes.SplitSeq(data, []byte("\n")) {
		if len(line) < 13 || line[12] != ' ' {
			continue
		}
		clock, err := time.Parse("15:04:05.000", string(line[:12]))
		if err != nil {
			continue
		}
		at := time.Date(start.Year(), start.Month(), start.Day(), clock.Hour(), clock.Minute(), clock.Second(), clock.Nanosecond(), start.Location())
		if at.Before(start.Truncate(time.Millisecond)) {
			at = at.AddDate(0, 0, 1)
		}
		if at.After(finished) {
			continue
		}
		lower := bytes.ToLower(line)
		for _, m := range handshakeMarkers {
			if bytes.Contains(lower, []byte(m.text)) && (times[m.signal] == 0 || times[m.signal] > at.UnixMilli()) {
				times[m.signal] = at.UnixMilli()
			}
		}
	}
}

func readWDAMarkers(exportDir string, observed map[string]bool, started, finished time.Time, times map[string]int64) []string {
	var native []string
	remaining := int64(2 << 20)
	entries := 0
	_ = filepath.WalkDir(exportDir, func(path string, d fs.DirEntry, err error) error {
		entries++
		if remaining <= 0 || entries > 2048 {
			return fs.SkipAll
		}
		if err != nil || !d.Type().IsRegular() {
			return nil
		}
		name := d.Name()
		if name != "testmanagerd.log" && name != "StandardOutputAndStandardError.txt" &&
			!(strings.HasPrefix(name, "Session-") && strings.HasSuffix(name, ".log")) {
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return nil
		}
		defer f.Close()
		content, _ := io.ReadAll(io.LimitReader(f, min(remaining, 512<<10)))
		remaining -= int64(len(content))
		observeHandshake(content, observed)
		archiveMoments(content, started, finished, times)
		native = mergeNativeErrors(native, nativeErrorCodes(content))
		return nil
	})
	return native
}

func observedSignals(observed map[string]bool) []string {
	var signals []string
	for _, marker := range handshakeMarkers {
		if observed[marker.signal] {
			signals = append(signals, marker.signal)
		}
	}
	return signals
}

func recordWDAFailure(root, working string, device Device, bundle string, pid, code int, started time.Time, output *wdaOutput, routes []protocol.DiagnosticMoment, cause error) error {
	finished := time.Now().UTC()
	record := wdaFailure{
		ID:      fmt.Sprintf("wda74-%s-%09d-%s", finished.Format("20060102T150405"), finished.Nanosecond(), rand.Text()[:8]),
		Started: started, Finished: finished, Device: device.HardwareHash, IOSVersion: device.OSVersion,
		Bundle: bundle, PID: pid, ExitCode: code, Result: "unavailable-or-over-limit", Export: "unavailable",
	}
	observed := map[string]bool{"exit-74": true}
	record.Timeline = routes
	launch := "xctest-launch"
	switch {
	case device.windowTransport == "wired" || device.DebugTransport == "usb":
		launch = "xctest-launch-usb"
	case device.windowTransport == "wifi" || device.DebugTransport == "wireless":
		launch = "xctest-launch-wifi"
	}
	record.Timeline = append(record.Timeline, protocol.DiagnosticMoment{At: started.UnixMilli(), Signal: launch})
	for _, m := range output.timeline() {
		observed[m.Signal] = true
		record.Timeline = append(record.Timeline, m)
	}

	record.NativeErrors = nativeErrorCodes(output.prefix.Bytes())
	stage := filepath.Join(working, "evidence")
	if err := os.Mkdir(stage, 0700); err != nil {
		record.ID = ""
		record.Signals = observedSignals(observed)
		return &wdaFailureError{cause, record}
	}
	archive := filepath.Join(working, "wda.xcresult")
	if boundedWDAArchive(archive) && os.Rename(archive, filepath.Join(stage, "wda.xcresult")) == nil {
		record.Result = "retained"
		out := filepath.Join(working, "export")
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		cmd := exec.CommandContext(ctx, "/usr/bin/xcrun", "xcresulttool", "export", "diagnostics",
			"--path", filepath.Join(stage, "wda.xcresult"), "--output-path", out)
		err := cmd.Run()
		cancel()
		if err == nil {
			record.Export = "exported"
		}
		archiveTimes := map[string]int64{}
		record.NativeErrors = mergeNativeErrors(record.NativeErrors, readWDAMarkers(out, observed, started, finished, archiveTimes))
		for _, m := range handshakeMarkers {
			if at, ok := archiveTimes[m.signal]; ok {
				i := slices.IndexFunc(record.Timeline, func(e protocol.DiagnosticMoment) bool { return e.Signal == m.signal })
				if i < 0 {
					record.Timeline = append(record.Timeline, protocol.DiagnosticMoment{At: at, Signal: m.signal})
				} else {
					record.Timeline[i].At = at
				}
			}
		}
	}
	slices.SortStableFunc(record.Timeline, func(a, b protocol.DiagnosticMoment) int { return cmp.Compare(a.At, b.At) })
	signals, nativeErrors := captureWDAFailureContext(stage, device, pid, started)
	record.NativeErrors = mergeNativeErrors(record.NativeErrors, nativeErrors)
	record.Signals = append(observedSignals(observed), signals...)
	summary, err := json.MarshalIndent(record, "", "  ")
	if err == nil {
		err = os.WriteFile(filepath.Join(stage, "summary.json"), append(summary, '\n'), 0600)
	}
	if err == nil {
		err = publishWDARecord(root, stage, record.ID)
	}
	if err != nil {
		record.ID = ""
	}
	return &wdaFailureError{cause, record}
}

func publishWDARecord(root, stage, id string) error {
	wdaStoreMu.Lock()
	defer wdaStoreMu.Unlock()
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	dest := filepath.Join(root, id)
	if err := os.Rename(stage, dest); err != nil {
		if !errors.Is(err, syscall.EXDEV) {
			return err
		}
		// A custom state directory can reside on another volume.
		if err := os.Mkdir(dest, 0700); err != nil {
			return err
		}
		if err := os.CopyFS(dest, os.DirFS(stage)); err != nil {
			_ = os.RemoveAll(dest)
			return err
		}
	}
	entries, err := os.ReadDir(root) // sorted by the timestamped record name
	if err != nil {
		return err
	}
	var records []string
	for _, entry := range entries {
		if entry.Name() != id && entry.IsDir() && strings.HasPrefix(entry.Name(), "wda74-") {
			records = append(records, entry.Name())
		}
	}
	for len(records) >= maxWDARecords {
		if err := os.RemoveAll(filepath.Join(root, records[0])); err != nil {
			return err
		}
		records = records[1:]
	}
	return nil
}
