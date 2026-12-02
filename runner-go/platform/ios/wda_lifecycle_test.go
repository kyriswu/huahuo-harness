package ios

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const fixtureInstalledWDA = "test.runner.xctrunner"

func TestPreparedWDAInstallsOnlyMissingOrDifferentSelectedBuild(t *testing.T) {
	for _, tc := range []struct {
		name, installed string
		signed          bool
		commit          bool
		installs        int
		wantErr         bool
	}{
		{"same build", "42", true, true, 0, false}, {"missing", "", true, true, 1, false},
		{"different build", "41", true, true, 1, false}, {"signature rejected", "", false, true, 0, true},
		{"false successful install", "", true, false, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) { sendWDA(w, 503, `{"value":{"ready":false}}`) })
			dev := fixtureDevice()
			dev.WDAOptions = WDALaunchOptions{BundleID: fixtureInstalledWDA, SignedAppPath: "/test/Runner.app", SignedBuild: "42"}
			installs := 0
			run := func(ctx context.Context, name string, args ...string) error {
				if name == "/usr/bin/codesign" {
					if !reflect.DeepEqual(args, []string{"--verify", "--deep", "--strict", "-R=identifier \"" + fixtureInstalledWDA + "\"", "/test/Runner.app"}) {
						t.Fatal(args)
					}
					if !tc.signed {
						return errors.New("invalid signing")
					}
					return nil
				}
				if len(args) > 3 && args[2] == "install" {
					if name != "xcrun" || !reflect.DeepEqual(args, []string{"devicectl", "device", "install", "app", "--device", dev.UDID, "/test/Runner.app"}) {
						t.Fatal(args)
					}
					installs++
					if tc.commit {
						tc.installed = "42"
					}
					return nil
				}
				apps := "[]"
				if tc.installed != "" {
					apps = `[{"bundleIdentifier":"` + fixtureInstalledWDA + `","version":"1.0","bundleVersion":"` + tc.installed + `"}]`
				}
				return installedWDAInventory(t, apps)(ctx, name, args...)
			}
			err := d.prepareWDABuild(t.Context(), dev, run)
			if (err != nil) != tc.wantErr || installs != tc.installs {
				t.Fatalf("installs %d error %v", installs, err)
			}
		})
	}
}

func TestWDAReadinessNeedsAVisibleWindow(t *testing.T) {
	for _, tc := range []struct {
		name            string
		visible, locked bool
		want            error
	}{
		{"readable", true, false, nil}, {"no visible window", false, false, ErrNoVisibleWindow}, {"locked", false, true, ErrWDAPasscodeRequired},
	} {
		t.Run(tc.name, func(t *testing.T) {
			closed := false
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
				v := ""
				switch r.Method + " " + r.URL.Path {
				case "GET /status":
					v = readyWDA
				case "POST /session":
					v = `{"value":{"sessionId":"prep"}}`
				case "GET /session/prep/wda/locked":
					if tc.locked {
						v = `{"value":true}`
					} else {
						v = `{"value":false}`
					}
				case "POST /session/prep/elements":
					v = `{"value":[{"ELEMENT":"window"}]}`
				case "GET /session/prep/element/window/displayed":
					if tc.visible {
						v = `{"value":true}`
					} else {
						v = `{"value":false}`
					}
				case "DELETE /session/prep":
					closed = true
					v = `{"value":null}`
				default:
					t.Fatalf("preparation should only read the window: %s %s", r.Method, r.URL.Path)
				}
				sendWDA(w, 200, v)
			})
			err := d.ProbeWindow(t.Context(), fixtureDevice())
			if !errors.Is(err, tc.want) || !closed {
				t.Fatal(err, closed)
			}
		})
	}
}

func installedWDAInventory(t *testing.T, apps string) runCommand {
	t.Helper()
	return func(ctx context.Context, name string, args ...string) error {
		t.Helper()
		if name == "xcrun" && len(args) > 3 && reflect.DeepEqual(args[:4], []string{"devicectl", "device", "info", "lockState"}) {
			// Older developer tools may not expose lock state. Existing startup must still work.
			return errors.New("lock state unavailable")
		}
		want := []string{"devicectl", "device", "info", "apps", "--device", fixtureUDID,
			"--include-all-apps", "--bundle-id", fixtureInstalledWDA, "--quiet", "--timeout", "8", "--json-output"}
		if name != "xcrun" || len(args) != len(want)+1 || !reflect.DeepEqual(args[:len(want)], want) {
			t.Fatalf("unexpected CoreDevice read: %s %v", name, args)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("inventory read has no deadline")
		}
		return os.WriteFile(args[len(want)], []byte(`{"info":{"outcome":"success"},"result":{"apps":`+apps+`}}`), 0600)
	}
}

func TestStartsOnlyExactInstalledWDATestRecipe(t *testing.T) {
	var recipe string
	driver := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/status" {
			t.Fatalf("unexpected route: %s %s", r.Method, r.URL.Path)
		}
		if recipe == "" {
			sendWDA(w, http.StatusServiceUnavailable, `{"value":{"ready":false}}`)
			return
		}
		sendWDA(w, http.StatusOK, readyWDA)
	})
	command := func(ctx context.Context, name string, args ...string) *exec.Cmd {
		t.Helper()
		if len(args) < 3 {
			t.Fatalf("unexpected Xcode command: %s %v", name, args)
		}
		recipe = args[2]
		want := []string{"test-without-building", "-xctestrun", recipe, "-destination", "platform=iOS,id=" + fixtureUDID,
			"-destination-timeout", "10", "-parallel-testing-enabled", "NO", "-resultBundlePath",
			filepath.Join(filepath.Dir(recipe), "wda.xcresult")}
		if name != xcodebuild || !reflect.DeepEqual(args, want) {
			t.Fatalf("unexpected Xcode command: %s %v", name, args)
		}
		if stat, err := os.Stat(recipe); err != nil || stat.Mode().Perm() != 0600 {
			t.Fatalf("staged recipe is inaccessible or not private: %v %v", stat, err)
		}
		xmlData, err := os.ReadFile(recipe)
		if err != nil {
			t.Fatal(err)
		}
		dec := xml.NewDecoder(strings.NewReader(string(xmlData)))
		for {
			if _, err := dec.Token(); err == io.EOF {
				break
			} else if err != nil {
				t.Fatalf("invalid recipe XML: %v", err)
			}
		}
		for _, need := range []string{
			"<key>UseDestinationArtifacts</key><true/>", "<key>UseUITargetAppProvidedByTests</key><true/>",
			"<key>TestHostBundleIdentifier</key><string>" + fixtureInstalledWDA + "</string>",
			"<key>UITargetAppBundleIdentifier</key><string>" + fixtureInstalledWDA + "</string>",
			"__TESTHOST__/PlugIns/WebDriverAgentRunner.xctest", "<key>USE_IP</key><string>127.0.0.1</string>",
			"<key>USE_PORT</key><string>8100</string>",
		} {
			if !strings.Contains(string(xmlData), need) {
				t.Errorf("recipe is missing %q", need)
			}
		}
		for _, forbidden := range []string{"TestBundlePath", "TestHostPath", "UITargetAppPath", "__TESTROOT__"} {
			if strings.Contains(string(xmlData), forbidden) {
				t.Errorf("recipe references a local artifact: %s", forbidden)
			}
		}
		return exec.CommandContext(ctx, "/bin/sleep", "30")
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	run := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)
	opts := WDALaunchOptions{BundleID: fixtureInstalledWDA}
	process, err := driver.startInstalledWDA(ctx, fixtureDevice(), opts, run, command)
	if err != nil || process.Endpoint != fixtureWDA || process.Done() == nil {
		t.Fatalf("unexpected launched process: %#v %v", process, err)
	}
	if _, err := driver.startInstalledWDA(ctx, fixtureDevice(), opts, run, command); !errors.Is(err, ErrWDAAlreadyManaged) {
		t.Fatalf("second launch did not stop before starting Xcode: %v", err)
	}
	deadline, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	if err := process.Close(deadline); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(recipe); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary recipe remained after close: %v", err)
	}
	reused, err := driver.startInstalledWDA(ctx, fixtureDevice(), opts, nil, nil)
	if err != nil || reused.Endpoint != fixtureWDA || reused.Done() != nil {
		t.Fatalf("already-running WDA was not reused: %#v %v", reused, err)
	}
	if err := reused.Close(deadline); err != nil {
		t.Fatal(err)
	}
}

func TestInstalledWDAPreflightsBlockUnrelatedEndpointsAndMissingBuild(t *testing.T) {
	const foreignStatus = `{"value":{"ready":true,"os":{"name":"iOS"},"build":{"productBundleIdentifier":"test.another.runner"}}}`
	opts := WDALaunchOptions{BundleID: fixtureInstalledWDA}
	t.Run("ready but different runner", func(t *testing.T) {
		driver := directWDA(t, func(w http.ResponseWriter, _ *http.Request) { sendWDA(w, http.StatusOK, foreignStatus) })
		if _, err := driver.startInstalledWDA(context.Background(), fixtureDevice(), opts, nil, nil); !errors.Is(err, ErrWDAIdentity) {
			t.Fatalf("unexpected identity check: %v", err)
		}
	})
	t.Run("absent installed bundle", func(t *testing.T) {
		driver := directWDA(t, func(w http.ResponseWriter, _ *http.Request) {
			sendWDA(w, http.StatusOK, `{"value":{"ready":false}}`)
		})
		run := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.lookalike"}]`)
		if _, err := driver.startInstalledWDA(context.Background(), fixtureDevice(), opts, run, nil); !errors.Is(err, ErrWDAAbsent) {
			t.Fatalf("unexpected installation check: %v", err)
		}
	})
	t.Run("private LAN not an exact tunnel", func(t *testing.T) {
		driver := Driver{Endpoints: map[string]string{fixtureUDID: "http://192.168.0.42:8100"}}
		if _, err := driver.startInstalledWDA(context.Background(), fixtureDevice(), opts, nil, nil); !errors.Is(err, ErrWDAEndpointBinding) {
			t.Fatalf("unexpected endpoint check: %v", err)
		}
	})
	t.Run("exact CoreDevice tunnel", func(t *testing.T) {
		device := fixtureDevice()
		device.WDAEndpoint = "http://[fd01:12::4]:8100"
		bind, err := wdaDeviceBinding(device.WDAEndpoint, device)
		if err != nil || bind != "fd01:12::4" {
			t.Fatalf("unexpected tunnel binding: %q %v", bind, err)
		}
		if _, err := wdaDeviceBinding("http://[fd01:12::5]:8100", device); !errors.Is(err, ErrWDAEndpointBinding) {
			t.Fatalf("different tunnel address was accepted: %v", err)
		}
	})
}

func TestProbeChecksXcodeAndInstalledRunnerBeforeWDAStarts(t *testing.T) {
	routes := 0
	driver := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/status" {
			t.Fatalf("unexpected probe route: %s %s", r.Method, r.URL.Path)
		}
		routes++
		sendWDA(w, http.StatusServiceUnavailable, `{"value":{"ready":false}}`)
	})
	checks := 0
	run := func(ctx context.Context, name string, args ...string) error {
		checks++
		if checks == 1 {
			if name != "xcrun" || !reflect.DeepEqual(args, []string{"--find", "xcodebuild"}) {
				t.Fatalf("unexpected tool probe: %s %v", name, args)
			}
			if _, ok := ctx.Deadline(); !ok {
				t.Fatal("Xcode lookup lacks a deadline")
			}
			return nil
		}
		return installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)(ctx, name, args...)
	}
	opts := WDALaunchOptions{BundleID: fixtureInstalledWDA}
	if err := driver.probeInstalledWDA(context.Background(), fixtureDevice(), opts, run); err != nil || checks != 3 || routes != 1 {
		t.Fatalf("unexpected prerequisite checks: commands=%d routes=%d error=%v", checks, routes, err)
	}
	checks, routes = 0, 0
	brokenXcode := func(context.Context, string, ...string) error {
		checks++
		return errors.New("no Xcode selected")
	}
	if err := driver.probeInstalledWDA(context.Background(), fixtureDevice(), opts, brokenXcode); !errors.Is(err, ErrWDAXcode) || checks != 1 || routes != 0 {
		t.Fatalf("missing Xcode did not stop the probe: commands=%d routes=%d error=%v", checks, routes, err)
	}
}

func TestPasscodeRequiredBlocksPreparationAndStartupBeforeXCTest(t *testing.T) {
	driver := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		sendWDA(w, http.StatusOK, `{"value":{"ready":false}}`)
	})
	lockReads := 0
	run := func(ctx context.Context, name string, args ...string) error {
		if name == "xcrun" && reflect.DeepEqual(args, []string{"--find", "xcodebuild"}) {
			return nil
		}
		want := []string{"devicectl", "device", "info", "lockState", "--device", fixtureUDID, "--quiet", "--timeout", "8", "--json-output"}
		if name == "xcrun" && len(args) == len(want)+1 && reflect.DeepEqual(args[:len(want)], want) {
			lockReads++
			return os.WriteFile(args[len(want)], []byte(`{"info":{"outcome":"success"},"result":{"passcodeRequired":true,"unlockedSinceBoot":true}}`), 0600)
		}
		return installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)(ctx, name, args...)
	}
	opts := WDALaunchOptions{BundleID: fixtureInstalledWDA}
	if err := driver.probeInstalledWDA(t.Context(), fixtureDevice(), opts, run); !errors.Is(err, ErrWDAPasscodeRequired) {
		t.Fatalf("wrong preparation outcome for locked phone: %v", err)
	}
	if _, err := driver.startInstalledWDA(t.Context(), fixtureDevice(), opts, run, func(context.Context, string, ...string) *exec.Cmd {
		t.Fatal("Xcode launched while the phone required a passcode")
		return nil
	}); !errors.Is(err, ErrWDAPasscodeRequired) {
		t.Fatalf("wrong startup outcome for locked phone: %v", err)
	}
	if lockReads != 2 {
		t.Fatalf("expected an independent current lock check on each attempt, got %d", lockReads)
	}
}

func TestInstalledWDAStartupTimeoutStopsChildAndRemovesRecipe(t *testing.T) {
	driver := directWDA(t, func(w http.ResponseWriter, _ *http.Request) {
		sendWDA(w, http.StatusOK, `{"value":{"ready":false}}`)
	})
	var recipe string
	command := func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		recipe = args[2]
		return exec.CommandContext(ctx, "/bin/sleep", "30")
	}
	run := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)
	opts := WDALaunchOptions{BundleID: fixtureInstalledWDA, Timeout: 200 * time.Millisecond}
	process, err := driver.startInstalledWDA(context.Background(), fixtureDevice(), opts, run, command)
	if !errors.Is(err, context.DeadlineExceeded) || process != nil || recipe == "" {
		t.Fatalf("unexpected startup timeout: recipe=%q process=%#v err=%v", recipe, process, err)
	}
	if _, err := os.Stat(recipe); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary recipe remained after startup timeout: %v", err)
	}
}

func TestWDAHandshakeEvidenceEndsBeforeInterrupt(t *testing.T) {
	const script = `trap 'echo "The test runner exited with code 74 before establishing connection."; touch "$1/interrupted"; exit 65' INT
if [ "$2" = "early" ]; then
    echo "The test runner exited with code 74 before establishing connection."
fi
touch "$1/ready"
while :; do sleep 0.02; done`
	for _, mode := range []string{"timeout", "cancel", "early"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			driver := directWDA(t, func(w http.ResponseWriter, _ *http.Request) {
				if mode == "cancel" {
					if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
						cancel()
					}
				}
				sendWDA(w, http.StatusOK, `{"value":{"ready":false}}`)
			})
			if mode != "early" {
				driver.DiagnosticDir = filepath.Join(dir, "diagnostics")
			}
			command := func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
				return exec.CommandContext(ctx, "/bin/sh", "-c", script, "wda-fixture", dir, mode)
			}
			run := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)
			opts := WDALaunchOptions{BundleID: fixtureInstalledWDA, Timeout: time.Second}
			_, err := driver.startInstalledWDA(ctx, fixtureDevice(), opts, run, command)
			if _, statErr := os.Stat(filepath.Join(dir, "interrupted")); statErr != nil {
				t.Fatalf("fixture did not report handling our interrupt: %v", statErr)
			}
			switch mode {
			case "early":
				if !errors.Is(err, ErrWDAStartup) || !strings.Contains(err.Error(), "74") {
					t.Fatalf("genuine handshake failure before deadline lost: %v", err)
				}
			case "cancel":
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("parent cancellation lost: %v", err)
				}
			case "timeout":
				if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "等待 WDA 在当前连接上就绪已超时") {
					t.Fatalf("missing startup timeout: %v", err)
				}
			}
			if mode != "early" {
				if strings.Contains(err.Error(), "74") {
					t.Fatalf("interrupt noise attributed to handshake: %v", err)
				}
				if _, statErr := os.Stat(driver.DiagnosticDir); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("cleanup generated a handshake record: %v", statErr)
				}
			}
		})
	}
}

func TestWDAStartupExplainsXCTestHandshakeExit(t *testing.T) {
	driver := directWDA(t, func(w http.ResponseWriter, _ *http.Request) {
		sendWDA(w, http.StatusServiceUnavailable, `{"value":{"ready":false}}`)
	})
	run := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)
	command := func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		return exec.CommandContext(ctx, "/bin/echo", "The test runner exited with code 74 before establishing connection.")
	}
	_, err := driver.startInstalledWDA(context.Background(), fixtureDevice(), WDALaunchOptions{BundleID: fixtureInstalledWDA}, run, command)
	if !errors.Is(err, ErrWDAStartup) {
		t.Fatalf("unexpected startup result: %v", err)
	}
	for _, want := range []string{"74", "控制会话", "连接记录"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in %q", want, err)
		}
	}
}

func TestHandshakeDiagnosticSurvivesLongXcodeLogsAndSplitWrites(t *testing.T) {
	var output wdaOutput
	filler := strings.Repeat("Xcode progress\n", 2000)
	for _, part := range []string{"Could not launch the test runner\n", filler, "The test runner exited with code ", "74 before establishing connection.\n", filler} {
		if _, err := io.WriteString(&output, part); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.Contains(output.failureSummary(), "控制会话") {
		t.Fatal("the generic Xcode error hid the handshake diagnostic")
	}
	for _, line := range []string{"xcodebuild exited with code 74", "The test runner exited with code 65 before establishing connection.", "Failed to retrieve test configuration from IDE."} {
		var other wdaOutput
		_, _ = io.WriteString(&other, line)
		if strings.Contains(other.failureSummary(), "有线") {
			t.Fatalf("unrelated failure received handshake recovery instructions: %s", line)
		}
	}
}
