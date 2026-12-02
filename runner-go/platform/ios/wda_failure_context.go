package ios

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
)

// A sample is taken after XCTest exits. Network state here is context, not proof of causality.
func captureWDAFailureContext(dir string, device Device, pid int, start time.Time) ([]string, []string) {
	if runtime.GOOS != "darwin" || !isConnectedDevice(device) || pid < 1 {
		return nil, nil
	}
	end := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	type sample struct {
		signals, codes []string
		note           string
	}
	results := make(chan sample, 3)
	go func() {
		out, err := readDiagnosticCommand(ctx, "/usr/sbin/scutil", "--nc", "list")
		s := sample{note: "macOS VPN status unavailable"}
		if err == nil && bytes.Contains(out, []byte("network connection services")) {
			state := "mac-vpn-inactive-after-exit"
			if bytes.Contains(out, []byte("(Connected)")) {
				state = "mac-vpn-active-after-exit"
			}
			s = sample{signals: []string{state}, note: state}
		}
		results <- s
	}()
	go func() {
		out, err := coreDeviceJSON(ctx, runCoreDevice, "device", "info", "details", "--device", device.UDID)
		s := sample{note: "CoreDevice status unavailable"}
		var d struct {
			Info   struct{ Outcome string }
			Result coreDevice
		}
		if err == nil && json.Unmarshal(out, &d) == nil && d.Info.Outcome == "success" {
			got := d.Result
			hw := got.HardwareProperties
			if hw == nil {
				hw = got.Properties.Hardware
			}
			if hw != nil && strings.EqualFold(hw.UDID, device.UDID) {
				c := got.ConnectionProperties
				transport := first(c.TransportType, got.Properties.Connection.TransportType)
				tunnel := first(c.TunnelState, got.Properties.Connection.TunnelState)
				switch transport {
				case "localNetwork", "network":
					s.signals = append(s.signals, "coredevice-wifi-after-exit")
				case "wired", "usb":
					s.signals = append(s.signals, "coredevice-wired-after-exit")
				}
				switch tunnel {
				case "unavailable", "disconnected":
					s.signals = append(s.signals, "coredevice-tunnel-down-after-exit")
				}
				if len(s.signals) > 0 {
					s.note = strings.Join(s.signals, " ")
				}
			}
		}
		results <- s
	}()
	go func() {
		s := sample{note: "macOS unified log unavailable"}
		// Select this xcodebuild or a device-specific CoreDevice/remoted message. PID alone
		// is not sufficient for the daemons since a Mac can host several phones.
		predicate := fmt.Sprintf(`(processIdentifier == %d OR ((process == "remoted" OR process == "CoreDeviceService") AND eventMessage CONTAINS[c] "%s")) AND (eventMessage CONTAINS[c] "Error Domain=" OR eventMessage CONTAINS[c] "transport connection lost" OR eventMessage CONTAINS[c] "network is unreachable")`, pid, device.UDID)
		const layout = "2006-01-02 15:04:05"
		out, err := readDiagnosticCommand(ctx, "/usr/bin/log", "show", "--info", "--style", "compact", "--start", start.Local().Format(layout), "--end", end.Add(time.Second).Local().Format(layout), "--predicate", predicate)
		if err == nil || len(out) > 0 {
			s.note = "sampled macOS unified log for this Xcode process and device"
			if err != nil {
				s.note = "partial macOS log sample"
			}
			s.codes = nativeErrorCodes(out)
			if len(s.codes) > 0 {
				s.note += "; native errors: " + strings.Join(s.codes, ", ")
			}
			lower := bytes.ToLower(out)
			if bytes.Contains(lower, []byte("transport connection lost")) || bytes.Contains(lower, []byte("network is unreachable")) {
				s.signals = []string{"host-transport-error"}
				s.note += "; explicit transport error observed"
			}
		}
		results <- s
	}()
	notes := []string{}
	var signals, codes []string
collect:
	for range 3 {
		select {
		case s := <-results:
			notes = append(notes, s.note)
			signals = append(signals, s.signals...)
			codes = append(codes, s.codes...)
		case <-ctx.Done():
			notes = append(notes, "remaining host queries timed out")
			break collect
		}
	}
	slices.Sort(signals)
	slices.Sort(notes)
	header := fmt.Sprintf("Xcode PID: %d\nStart: %s\nObserved after exit: %s\n", pid, start.Format(time.RFC3339Nano), end.Format(time.RFC3339Nano))
	_ = os.WriteFile(filepath.Join(dir, "host.txt"), []byte(header+strings.Join(notes, "\n")+"\n"), 0600)
	return signals, codes
}

type diagnosticBuffer struct{ data bytes.Buffer }

func (b *diagnosticBuffer) Write(p []byte) (int, error) {
	const limit = 64 << 10
	_, _ = b.data.Write(p[:min(len(p), limit-b.data.Len())])
	return len(p), nil
}

func readDiagnosticCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	var out diagnosticBuffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = 200 * time.Millisecond
	cmd.Stdout = &out
	err := cmd.Run()
	return out.data.Bytes(), err
}

// Only stable native domain/code pairs leave the Mac. Messages may contain paths or app data.
var wdaNativeError = regexp.MustCompile(`\bDomain=(NSPOSIXErrorDomain|NSURLErrorDomain|NSMachErrorDomain|DVTDeviceErrorDomain|com\.apple\.dt\.CoreDeviceError|FBSOpenApplicationErrorDomain|XCTHTestOperationCoordinatorErrorDomain)\s+Code=(-?[0-9]{1,7})\b`)

func nativeErrorCodes(text []byte) []string {
	var codes []string
	for _, match := range wdaNativeError.FindAllSubmatch(text, -1) {
		code := string(match[1]) + ":" + string(match[2])
		if !slices.Contains(codes, code) {
			codes = append(codes, code)
		}
		if len(codes) == 4 {
			break
		}
	}
	return codes
}
