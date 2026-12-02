package android

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNewTransportReattachesOnlyItsOwnCase(t *testing.T) {
	ctx := context.Background()
	const credential = "test-node-credential-used-only-inside-this-process"
	for _, tc := range []string{"ours", "other task", "other node", "other phone", "other app", "legacy", "two sessions", "unreadable", "shutting down", "status timeout", "configure failed"} {
		t.Run(tc, func(t *testing.T) {
			f := fixture{serial: testSerial}
			options := Options{NodeID: "mac-1", ADBPath: "adb-fixture"}
			options.SetHelperIdentity(credential)
			previous := &Session{driver: New(options), hardwareHash: AndroidHardwareHash(testSerial), transportID: "old"}
			run := "test-run"
			switch tc {
			case "other node":
				opts := options
				opts.NodeID = "mac-2"
				opts.SetHelperIdentity(credential)
				previous.driver = New(opts)
			case "other phone":
				previous.hardwareHash = AndroidHardwareHash("other-phone")
			case "other task":
				run = "other-test"
			}
			app := appID
			if tc == "other app" {
				app = "com.other.app"
			}
			tag := previous.helperOwner(app, run)
			if tc == "legacy" {
				tag = ""
			}
			if tag != "" && (len(tag) != 64 || strings.Contains(tag, credential)) {
				t.Fatal("invalid ownership marker")
			}
			entry := map[string]any{"id": "old-session", "sessionId": "old-session", "capabilities": map[string]string{ownerCapability: tag, "appPackage": app}}
			entries := []any{entry}
			if tc == "two sessions" {
				entries = append(entries, entry)
			}
			if tc == "shutting down" {
				entries = []any{}
			}
			operations := make(chan string, 8)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := r.Method + " " + r.URL.Path
				operations <- path
				var value any
				switch path {
				case "GET /status":
					if tc == "status timeout" {
						<-r.Context().Done()
						return
					}
					value = map[string]bool{"ready": true}
				case "GET /sessions":
					if tc == "unreadable" {
						w.WriteHeader(503)
						return
					}
					value = entries
				case "POST /session/old-session/appium/settings", "DELETE /session/old-session":
					if tc == "configure failed" && strings.HasPrefix(path, "POST ") {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					if tc != "ours" && tc != "status timeout" {
						t.Errorf("modified an unowned session: %s", path)
					}
				default:
					t.Errorf("unexpected session operation %s", path)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"value": value})
			}))
			defer srv.Close()
			port := strings.TrimPrefix(srv.URL, "http://127.0.0.1:")
			options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "-t 41 shell pidof " + serverPackage:
					return []byte("4172"), nil
				case "-t 41 shell ps -A -o PID,PPID,ARGS":
					return []byte("PID PPID ARGS\n"), nil // Reattached server exits after DELETE.
				case "-t 41 shell pm list instrumentation " + serverPackage:
					return []byte("instrumentation:" + instrument + " (target=" + serverPackage + ")"), nil
				case "-t 41 forward tcp:0 tcp:6790":
					return []byte(port), nil
				case "-t 41 forward --remove tcp:" + port:
					return nil, nil
				}
				if strings.Contains(strings.Join(args, " "), "force-stop") {
					t.Fatal("stopped existing instrumentation")
				}
				return f.run(ctx, limit, exe, args...)
			}
			s, err := New(options).Bind(ctx, service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			err = s.StartExtendedUI(ctx, appID, "test-run")
			accepted := tc == "ours" || tc == "status timeout"
			if accepted {
				if err != nil || s.extended == nil || s.extended.id != "old-session" || s.extended.process != nil {
					t.Fatalf("old session not attached: %v", err)
				}
				if err := s.CloseExtendedUI(ctx); err != nil {
					t.Fatal(err)
				}
			} else {
				expected := errForeignHelper
				if tc == "configure failed" {
					expected = ErrUI
				}
				if tc == "unreadable" || tc == "shutting down" {
					expected = ErrExtendedSessionLost
				}
				if !errors.Is(err, expected) || s.extended != nil {
					t.Fatalf("expected classified and detached; got %v", err)
				}
			}
			close(operations)
			var seen []string
			for op := range operations {
				seen = append(seen, op)
			}
			want := "GET /status|GET /sessions"
			if tc == "configure failed" {
				want += "|POST /session/old-session/appium/settings"
			}
			if accepted {
				want += "|POST /session/old-session/appium/settings|GET /sessions|DELETE /session/old-session"
			}
			if strings.Join(seen, "|") != want {
				t.Fatal(seen)
			}
		})
	}
}

// The adb shell process and the Android am watcher are different processes.
// Simulate a route loss by sending HUP to both; clearing the application or
// starting another instrumentation would make this test pass for the wrong reason.
func TestHandsetInstrumentationWatcherSurvivesADBShellDisconnect(t *testing.T) {
	dir := t.TempDir()
	put := func(name, script string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := exec.LookPath("setsid"); err != nil {
		// macOS has no setsid executable. Leave the additional session
		// isolation out and explicitly deliver the transport's HUP below.
		put("setsid", "exec \"$@\"\n")
	}
	put("am", `[ "$1" = instrument ] && [ "$2" = -w ] || exit 2
echo "$$" > "$PROBE/started"
while [ ! -f "$PROBE/release" ]; do sleep .05; done
echo completed > "$PROBE/done"
`)
	shell := exec.Command("sh", "-c", instrumentShell(""))
	shell.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "PROBE="+dir)
	if err := shell.Start(); err != nil {
		t.Fatal(err)
	}
	finished := false
	t.Cleanup(func() {
		_ = os.WriteFile(filepath.Join(dir, "release"), nil, 0600)
		if !finished {
			_ = shell.Process.Kill()
			_ = shell.Wait()
		}
	})
	read := func(file string) string {
		t.Helper()
		end := time.Now().Add(3 * time.Second)
		for time.Now().Before(end) {
			raw, _ := os.ReadFile(filepath.Join(dir, file))
			if s := strings.TrimSpace(string(raw)); s != "" {
				return s
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for watcher %s", file)
		return ""
	}
	pid, err := strconv.Atoi(read("started"))
	if err != nil || pid <= 1 {
		t.Fatal("invalid watcher PID")
	}
	if err := shell.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = shell.Wait()
	finished = true
	if err := syscall.Kill(pid, syscall.SIGHUP); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "release"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if read("done") != "completed" {
		t.Fatal("lost watcher on transport disconnect")
	}
}
