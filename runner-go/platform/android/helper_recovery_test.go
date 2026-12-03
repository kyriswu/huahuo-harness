package android

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

const confirmedInput = "<hierarchy>" +
	"<node package=\"" + appID + "\" class=\"android.widget.EditText\" focused=\"false\" bounds=\"[1,1][8,8]\"/>" +
	"<node package=\"" + appID + "\" class=\"android.widget.EditText\" focused=\"true\" bounds=\"[1,10][8,18]\"/>" +
	"</hierarchy>"

type strandedHelper struct {
	options                               Options
	owner                                 string
	server                                *httptest.Server
	watcher                               bool
	signals, dumps, blockedDumps, removes int
	foreign, rejectSettings, httpDeleted  atomic.Bool
	deleteUnavailable                     atomic.Bool
	deletes, foreignDeletes               atomic.Int32
}

func newStrandedHelper(t *testing.T) *strandedHelper {
	t.Helper()
	h := &strandedHelper{watcher: true}
	h.options = Options{ADBPath: "adb-fixture", NodeID: "test-mac", ReconnectStatePath: filepath.Join(t.TempDir(), "wireless.json")}
	h.options.SetHelperIdentity("not-a-real-credential")
	device := &Session{driver: New(h.options), hardwareHash: AndroidHardwareHash(testSerial)}
	h.owner = device.helperOwner(appID, "first-run")
	if err := device.trackHelperOwner(h.owner); err != nil {
		t.Fatal(err)
	}
	h.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var value any
		switch r.Method + " " + r.URL.Path {
		case "GET /status":
			value = map[string]bool{"ready": true}
		case "GET /sessions":
			if h.httpDeleted.Load() {
				value = []any{}
				break
			}
			owner := h.owner
			if h.foreign.Load() {
				owner = strings.Repeat("9", 64)
			}
			value = []map[string]any{{"sessionId": "session", "capabilities": map[string]string{"appPackage": appID, ownerCapability: owner}}}
		case "POST /session/session/appium/settings":
			if h.rejectSettings.Load() {
				w.WriteHeader(503)
				return
			}
		case "DELETE /session/session":
			if h.deleteUnavailable.Load() {
				<-r.Context().Done()
				return
			}
			h.deletes.Add(1)
			if h.foreign.Load() {
				h.foreignDeletes.Add(1)
			}
			// The WebDriver session and the Android binder caller can exit
			// independently. TERM alone leaves this session addressable.
			h.httpDeleted.Store(true)
		default:
			t.Errorf("unexpected WebDriver mutation or read: %s %s", r.Method, r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"value": value})
	}))
	t.Cleanup(h.server.Close)
	port := strings.TrimPrefix(h.server.URL, "http://127.0.0.1:")
	f := fixture{serial: testSerial, foreground: activities}
	h.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
		cmd := strings.Join(args, " ")
		switch cmd {
		case "forward --list":
			return nil, nil
		case "-t 41 shell ps -A -o PID,PPID,ARGS":
			table := "PID PPID ARGS\n"
			if h.watcher {
				table += "3456 1 app_process /system/bin com.android.commands.am.Am instrument -w -e disableAnalytics true -e " + ownerCapability + " " + h.owner + " " + instrument + "\n"
			}
			return []byte(table), nil
		case "-t 41 shell cat /proc/3456/stat":
			return []byte("3456 (app_process) S " + strings.Repeat("0 ", 18) + "12000\n"), nil
		case "-t 41 shell " + fmt.Sprintf(signalWatcherScript, "3456", h.owner, "12000"):
			h.signals++
			h.watcher = false
			return []byte("signalled"), nil
		case "-t 41 shell pm list instrumentation " + serverPackage:
			return []byte("instrumentation:" + instrument + " (target=" + serverPackage + ")"), nil
		case "-t 41 shell pidof " + serverPackage:
			return []byte("4067"), nil
		case "-t 41 forward tcp:0 tcp:6790":
			return []byte(port), nil
		case "-t 41 forward --remove tcp:" + port:
			h.removes++
			return nil, nil
		case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
			h.dumps++
			if h.watcher {
				h.blockedDumps++
				return []byte("Killed\n"), nil
			}
			return []byte(confirmedInput), nil
		}
		if strings.Contains(cmd, "shell input") || strings.Contains(cmd, "force-stop") || strings.Contains(cmd, "kill -TERM") {
			t.Fatalf("unexpected device mutation: %s", cmd)
		}
		return f.run(ctx, limit, exe, args...)
	}
	return h
}

func (h *strandedHelper) bindAfterRestart(t *testing.T) *Session {
	t.Helper()
	s, err := New(h.options).Bind(context.Background(), service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestColdCaseReadsOriginalFocusedInputAfterHelperOccupancy(t *testing.T) {
	for _, run := range []string{"first-run", "next-run"} {
		t.Run(run, func(t *testing.T) {
			h := newStrandedHelper(t)
			s := h.bindAfterRestart(t)
			ctx := context.Background()
			if err := s.PrepareHelperCase(ctx, appID, run); err != nil {
				t.Fatal(err)
			}
			focus := Locator{"xpath", `(//android.widget.EditText)[2][@focused="true"]`}
			nodes, err := s.FindAll(ctx, appID, focus)
			if err != nil || len(nodes) != 1 || !nodes[0].Focused || nodes[0].Bounds.Top != 10 {
				t.Fatalf("original second input was not verified: %+v %v", nodes, err)
			}
			wantBlocked := 0
			if run == "first-run" {
				wantBlocked = 1
			}
			if h.signals != 1 || h.blockedDumps != wantBlocked || h.dumps != wantBlocked+1 || h.removes < 1 || h.deletes.Load() != 1 {
				t.Fatalf("signals=%d blocked=%d dumps=%d removed forwards=%d deletes=%d", h.signals, h.blockedDumps, h.dumps, h.removes, h.deletes.Load())
			}
			if got, err := s.pendingHelperOwner(); got != "" || err != nil {
				t.Fatalf("obsolete receipt: %q %v", got, err)
			}
			if s.TakeHelperRecoveryNote() == "" {
				t.Fatal("recovery missing from report")
			}
		})
	}
}

func TestManagedClosePreservesReplacementEvenWithSameSessionID(t *testing.T) {
	for _, test := range []string{"owned detached watcher", "replaced HTTP client", "failed reattach"} {
		t.Run(test, func(t *testing.T) {
			h := newStrandedHelper(t)
			s := h.bindAfterRestart(t)
			ctx := context.Background()
			if err := s.PrepareHelperCase(ctx, appID, "first-run"); err != nil {
				t.Fatal(err)
			}
			h.rejectSettings.Store(test == "failed reattach")
			err := s.StartExtendedUI(ctx, appID, "first-run")
			if test == "failed reattach" {
				if !errors.Is(err, ErrUI) || h.signals != 0 || h.deletes.Load() != 0 || !h.watcher || s.extended != nil || h.removes != 1 {
					t.Fatalf("failed attach modified original session: %v; signals=%d deletes=%d", err, h.signals, h.deletes.Load())
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			h.foreign.Store(test == "replaced HTTP client")
			err = s.CloseExtendedUI(ctx)
			if h.foreign.Load() {
				if !errors.Is(err, errForeignHelper) || h.signals != 0 || h.foreignDeletes.Load() != 0 || !h.watcher || h.removes != 1 {
					t.Fatalf("foreign session modified: err=%v signals=%d deletes=%d", err, h.signals, h.foreignDeletes.Load())
				}
				if got, err := s.pendingHelperOwner(); got != h.owner || err != nil {
					t.Fatalf("foreign veto lost receipt: %q %v", got, err)
				}
			} else if err != nil || h.signals != 1 || h.watcher || h.removes != 1 {
				t.Fatalf("failed to release after DELETE error: %v; signals=%d", err, h.signals)
			}
		})
	}
}

func TestComplexStepRecoversOnlyFromConfirmedEmptyOwnedSession(t *testing.T) {
	for _, scenario := range []string{"ready on retry", "still empty", "foreign", "unreadable", "no receipt"} {
		t.Run(scenario, func(t *testing.T) {
			h := newStrandedHelper(t)
			var probes atomic.Int32
			// Count complete start/reattach attempts, distinct from the release
			// guard's second GET /sessions on the original watcher.
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/status":
					probes.Add(1)
				case "/sessions":
					switch {
					case scenario == "foreign":
						h.foreign.Store(true)
					case scenario == "unreadable":
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					case scenario == "ready on retry" && probes.Load() == 2:
						// The retry sees a healthy, attachable session on this case.
					default:
						_, _ = w.Write([]byte(`{"value":[]}`))
						return
					}
				}
				h.server.Config.Handler.ServeHTTP(w, r)
			}))
			t.Cleanup(server.Close)
			newPort := strings.TrimPrefix(server.URL, "http://127.0.0.1:")
			oldPort := strings.TrimPrefix(h.server.URL, "http://127.0.0.1:")
			originalADB := h.options.Run
			h.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "-t 41 forward tcp:0 tcp:6790":
					return []byte(newPort), nil
				case "-t 41 forward --remove tcp:" + newPort:
					args[4] = "tcp:" + oldPort
				}
				return originalADB(ctx, limit, exe, args...)
			}
			s := h.bindAfterRestart(t)
			ctx := context.Background()
			if scenario == "no receipt" {
				if err := s.clearHelperOwner(h.owner); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.PrepareHelperCase(ctx, appID, "first-run"); err != nil {
				t.Fatal(err)
			}
			err := s.StartExtendedUI(ctx, appID, "first-run")
			if scenario == "ready on retry" || scenario == "still empty" {
				if probes.Load() != 2 || h.signals != 1 || (err == nil) != (scenario == "ready on retry") {
					t.Fatalf("retry: probes=%d signals=%d error=%v", probes.Load(), h.signals, err)
				}
				if scenario == "still empty" && !errors.Is(err, ErrExtendedSessionLost) {
					t.Fatal(err)
				}
			} else if err == nil || probes.Load() != 1 || h.signals != 0 || !h.watcher {
				t.Fatalf("unverified helper modified: probes=%d signals=%d err=%v", probes.Load(), h.signals, err)
			}
		})
	}
}

// A lost DELETE (or an unresponsive session list) can leave a live Appium
// session after the Android binder caller is gone. Only the exact old
// ownership proof may be used to delete that leftover on the next run.
func TestNextComplexCaseAfterNativeRecovery(t *testing.T) {
	for _, deferredDelete := range []bool{false, true} {
		name := "responsive session"
		if deferredDelete {
			name = "session HTTP timed out"
		}
		t.Run(name, func(t *testing.T) {
			h := newStrandedHelper(t)
			ctx := context.Background()
			h.deleteUnavailable.Store(deferredDelete)
			previous := h.bindAfterRestart(t)
			if err := previous.PrepareHelperCase(ctx, appID, "first-run"); err != nil {
				t.Fatal(err)
			}
			focus := Locator{"xpath", `(//android.widget.EditText)[2][@focused="true"]`}
			nodes, err := previous.FindAll(ctx, appID, focus)
			if err != nil || len(nodes) != 1 || !nodes[0].Focused || h.watcher {
				t.Fatalf("native recovery: nodes=%v watcher=%v error=%v", nodes, h.watcher, err)
			}
			pending, err := previous.pendingHelperOwner()
			if err != nil || (deferredDelete && pending != h.owner) || (!deferredDelete && pending != "") || h.httpDeleted.Load() == deferredDelete {
				t.Fatalf("receipt did not match actual HTTP cleanup: pending=%q deferred=%v deleted=%v error=%v", pending, deferredDelete, h.httpDeleted.Load(), err)
			}
			h.deleteUnavailable.Store(false)
			// Start the second case with a new Driver (simulated Runner restart).
			// The old server continues answering /sessions until DELETE actually
			// reaches it. Only a new real StartExtendedUI launch brings the new
			// fake server online and accepts POST /session for this case.
			launchFlag := filepath.Join(t.TempDir(), "new-helper")
			fakeADB := filepath.Join(t.TempDir(), "adb-fixture")
			if err := os.WriteFile(fakeADB, []byte("#!/bin/sh\ntouch '"+launchFlag+"'\nexec sleep 60\n"), 0700); err != nil {
				t.Fatal(err)
			}
			complex := Locator{"xpath", `//android.widget.EditText[@focusable="true"]`}
			var newSessions, elementReads atomic.Int32
			nextOwner := previous.helperOwner(appID, "second-run")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !h.httpDeleted.Load() {
					h.server.Config.Handler.ServeHTTP(w, r)
					return
				}
				if _, err := os.Stat(launchFlag); os.IsNotExist(err) {
					w.WriteHeader(503)
					return
				}
				var value any
				switch r.Method + " " + r.URL.Path {
				case "GET /status":
					value = map[string]bool{"ready": true}
				case "POST /session":
					var req struct {
						Capabilities struct{ FirstMatch []map[string]string }
					}
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Capabilities.FirstMatch) != 1 || req.Capabilities.FirstMatch[0][ownerCapability] != nextOwner {
						t.Errorf("wrong case owner on new session")
					}
					newSessions.Add(1)
					value = map[string]string{"sessionId": "new"}
				case "POST /session/new/appium/settings":
				case "POST /session/new/elements":
					var req struct{ Strategy, Selector string }
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Strategy != complex.Using || req.Selector != complex.Value {
						t.Error("wrong complex query")
					}
					elementReads.Add(1)
					value = []map[string]string{{"ELEMENT": "input"}}
				case "GET /session/new/element/input/attribute/package":
					value = appID
				case "GET /session/new/element/input/rect":
					value = map[string]int{"x": 1, "y": 10, "width": 7, "height": 8}
				case "GET /session/new/element/input/attribute/displayed", "GET /session/new/element/input/attribute/enabled":
					value = "true"
				case "GET /session/new/element/input/text":
					value = ""
				default:
					t.Errorf("unexpected helper request %s %s", r.Method, r.URL.Path)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"value": value})
			}))
			t.Cleanup(server.Close)
			h.options.ADBPath = fakeADB
			oldADB := h.options.Run
			newPort := strings.TrimPrefix(server.URL, "http://127.0.0.1:")
			oldPort := strings.TrimPrefix(h.server.URL, "http://127.0.0.1:")
			h.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "-t 41 forward tcp:0 tcp:6790":
					return []byte(newPort), nil
				case "-t 41 forward --remove tcp:" + newPort:
					args[4] = "tcp:" + oldPort
				case "-t 41 shell pidof " + serverPackage:
					if h.httpDeleted.Load() {
						if _, err := os.Stat(launchFlag); os.IsNotExist(err) {
							return nil, ErrADB
						}
					}
				}
				return oldADB(ctx, limit, "adb-fixture", args...)
			}
			s := h.bindAfterRestart(t)
			if err := s.PrepareHelperCase(ctx, appID, "second-run"); err != nil {
				t.Fatal(err)
			}
			if err := s.StartExtendedUI(ctx, appID, "second-run"); err != nil {
				t.Fatal(err)
			}
			if s.extended == nil || s.extended.process == nil {
				t.Fatal("expected fresh server process")
			}
			t.Cleanup(func() { _ = s.extended.process.Process.Kill(); <-s.extended.exited })
			matches, err := s.FindAll(ctx, appID, complex)
			if err != nil || len(matches) != 1 || !matches[0].Visible || h.signals != 1 || h.deletes.Load() != 1 || h.foreignDeletes.Load() != 0 || newSessions.Load() != 1 || elementReads.Load() != 1 {
				t.Fatalf("complex lookup=%+v error=%v signals=%d old deletes=%d new sessions=%d lookups=%d", matches, err, h.signals, h.deletes.Load(), newSessions.Load(), elementReads.Load())
			}
		})
	}
}
