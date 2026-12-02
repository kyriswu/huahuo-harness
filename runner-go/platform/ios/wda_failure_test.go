package ios

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestFailureEvidenceThroughManagedStartup(t *testing.T) {
	for _, tc := range []struct {
		name, output string
		capture      bool
	}{
		{"handshake", "Running tests...\npeer refused channel request for \"dtxproxy:XCTestDriverInterface:XCTestManager_IDEInterface\"\nThe test runner exited with code 74 before establishing connection.", true},
		{"trust", "The application could not be launched because the Developer App Certificate is not trusted.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			driver := directWDA(t, func(w http.ResponseWriter, _ *http.Request) {
				sendWDA(w, http.StatusServiceUnavailable, `{"value":{"ready":false}}`)
			})
			driver.DiagnosticDir = filepath.Join(t.TempDir(), "diagnostics")
			command := func(ctx context.Context, _ string, args ...string) *exec.Cmd {
				working := filepath.Dir(args[2])
				archive := filepath.Join(working, "wda.xcresult")
				if err := os.Mkdir(archive, 0700); err != nil {
					t.Fatal(err)
				}
				// An incomplete archive simulates xcresulttool being unable to export.
				if err := os.WriteFile(filepath.Join(archive, "fixture"), []byte("private-content"), 0600); err != nil {
					t.Fatal(err)
				}
				return exec.CommandContext(ctx, "/bin/echo", "private-content\n"+tc.output)
			}
			run := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)
			_, err := driver.startInstalledWDA(t.Context(), fixtureDevice(), WDALaunchOptions{BundleID: fixtureInstalledWDA}, run, command)
			if !errors.Is(err, ErrWDAStartup) {
				t.Fatalf("original error lost: %v", err)
			}
			var annotated interface{ WDADiagnostic() (string, []string) }
			if errors.As(err, &annotated) != tc.capture {
				t.Fatalf("wrong evidence classification: %v", err)
			}
			if !tc.capture {
				if _, statErr := os.Stat(driver.DiagnosticDir); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("non-74 wrote evidence: %v", statErr)
				}
				return
			}
			id, signals := annotated.WDADiagnostic()
			if len(id) > 80 || !strings.Contains(err.Error(), id) || !slices.Contains(signals, "channel-refused") || !slices.Contains(signals, "runner-started") || !slices.Contains(signals, "exit-74") {
				t.Fatalf("missing correlation or markers: %v / %v", err, signals)
			}
			dir := filepath.Join(driver.DiagnosticDir, id)
			stat, statErr := os.Stat(dir)
			if statErr != nil || stat.Mode().Perm() != 0700 {
				t.Fatalf("record privacy: %v, %v", stat, statErr)
			}
			data, readErr := os.ReadFile(filepath.Join(dir, "summary.json"))
			if readErr != nil {
				t.Fatal(readErr)
			}
			var record wdaFailure
			if json.Unmarshal(data, &record) != nil || record.ID != id || record.Result != "retained" || record.Export != "unavailable" || strings.Contains(string(data), "private-content") || strings.Contains(err.Error(), "private-content") {
				t.Fatalf("incorrect summary: %s", data)
			}
			if _, err := os.Stat(filepath.Join(dir, "wda.xcresult", "fixture")); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestArchiveLimitsAndExportMarkers(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "Session-XCTest.log")
	if err := os.WriteFile(file, []byte("Successfully connected to testmanagerd\nListening for proxy connection request from the test bundle\nHandling proxy channel request from test runner\nError Domain=NSPOSIXErrorDomain Code=61 private-text\n"), 0600); err != nil {
		t.Fatal(err)
	}
	observed := map[string]bool{}
	codes := readWDAMarkers(dir, observed, time.Now(), time.Now(), map[string]int64{})
	if !slices.Equal(codes, []string{"NSPOSIXErrorDomain:61"}) {
		t.Fatalf("archive codes %v", codes)
	}
	for _, s := range []string{"testmanager-connected", "proxy-listening", "proxy-handled"} {
		if !observed[s] {
			t.Fatal(s)
		}
	}
	if observed["channel-refused"] {
		t.Fatal("inferred an unobserved refusal")
	}
	if !boundedWDAArchive(dir) {
		t.Fatal("small archive rejected")
	}
	if err := os.Truncate(file, maxWDAResultBytes+1); err != nil {
		t.Fatal(err)
	}
	if boundedWDAArchive(dir) {
		t.Fatal("oversize archive accepted")
	}
	if err := os.Truncate(file, 0); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(os.TempDir(), filepath.Join(dir, "unrelated")); err != nil {
		t.Fatal(err)
	}
	if boundedWDAArchive(dir) {
		t.Fatal("symlink accepted")
	}
}

func TestWDARecordRetention(t *testing.T) {
	root := t.TempDir()
	touch := func(name string) {
		t.Helper()
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	touch("unrelated")
	for _, id := range []string{"wda74-01", "wda74-02", "wda74-03", "wda74-04"} {
		stage := t.TempDir()
		if err := publishWDARecord(root, stage, id); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "wda74-01")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old record survived")
	}
	for _, name := range []string{"wda74-02", "wda74-03", "wda74-04", "unrelated"} {
		if _, err := os.Stat(filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestWDAStorageFailureStillReportsConfirmedSignals(t *testing.T) {
	var out wdaOutput
	_, _ = out.Write([]byte("Running tests..."))
	err := recordWDAFailure(t.TempDir(), filepath.Join(t.TempDir(), "missing"), Device{}, fixtureInstalledWDA, 0, 65, time.Now(), &out, nil, ErrWDAStartup)
	var annotated *wdaFailureError
	if !errors.As(err, &annotated) || !errors.Is(err, ErrWDAStartup) {
		t.Fatalf("missing typed failure: %v", err)
	}
	id, signals := annotated.WDADiagnostic()
	if id != "" || !slices.Equal(signals, []string{"runner-started", "exit-74"}) {
		t.Fatalf("promised missing evidence or lost observation: %s %v", id, signals)
	}
}

func TestArchiveMomentsAtMidnightAndSplitLateRefusal(t *testing.T) {
	from := time.Date(2026, 11, 30, 23, 59, 59, 100000000, time.Local)
	times := map[string]int64{}
	archiveMoments([]byte("23:59:59.200 xcodebuild Successfully connected to testmanagerd\n00:00:01.125 xcodebuild Exiting due to IDE disconnection\n02:11:12.000 xcodebuild Handling proxy channel request from test runner"), from, from.Add(3*time.Second), times)
	if times["testmanager-connected"] != from.Add(100*time.Millisecond).UnixMilli() || times["ide-disconnected"] != from.Add(2025*time.Millisecond).UnixMilli() || len(times) != 2 {
		t.Fatalf("wrong archive times %v", times)
	}
	var out wdaOutput
	_, _ = out.Write([]byte(strings.Repeat("x", 32000)))
	_, _ = out.Write([]byte("peer refused channel request for \"dtxproxy:XCTest"))
	_, _ = out.Write([]byte("DriverInterface:XCTestManager_IDEInterface\""))
	if len(out.timeline()) != 1 || out.timeline()[0].Signal != "channel-refused" || out.prefix.Len() != 16<<10 {
		t.Fatalf("missing late split refusal %v", out.timeline())
	}
}

func TestRouteHistoryIgnoresDuplicateInventoryAndSeparatesPhones(t *testing.T) {
	var h WDARouteHistory
	now := time.Now()
	a := Device{HardwareHash: "a", Connection: Connected, DebugTransport: "usb"}
	b := Device{HardwareHash: "b", Connection: Connected, DebugTransport: "wireless", WDAEndpoint: "private"}
	h.observe([]Device{a, b}, now, false)
	h.observe([]Device{a, b}, now.Add(time.Second), false)
	a.DebugTransport = "wireless"
	b.WDAEndpoint = "private2"
	h.observe([]Device{a, b}, now.Add(2*time.Second), true)
	h.observe([]Device{a}, now.Add(3*time.Second), false)
	got := h.recent("a", now)
	if len(got) != 3 || got[0].Signal != "mac-network-change" || got[1].Signal != "device-usb" || got[2].Signal != "device-wifi" {
		t.Fatalf("inventory %v", got)
	}
	other := h.recent("b", now)
	if len(other) != 4 || other[2].Signal != "device-tunnel-changed" || other[3].Signal != "device-offline" {
		t.Fatalf("other phone %v", other)
	}
	if len(h.recent("a", now.Add(time.Hour))) != 0 {
		t.Fatal("stale observations")
	}
}
