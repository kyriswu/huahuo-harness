package android

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestNextCaseRecoversOnlyTheProvedDetachedHelper(t *testing.T) {
	const pid = "4067"
	for _, tc := range []struct {
		name                             string
		foreign, competing, unresponsive bool
	}{
		{name: "owned previous session"},
		{name: "foreign session after wake", foreign: true},
		{name: "competing forward", competing: true},
		{name: "owner unreadable after wake", unresponsive: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex // ADB power queries and WebDriver reads can overlap.
			oldAlive, awake, floating := true, false, false
			var probes, wakes, restores, deletions int
			f := fixture{serial: testSerial}
			ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
			defer cancel()

			opts := Options{ADBPath: "adb-fixture", NodeID: "test-mac", ReconnectStatePath: filepath.Join(t.TempDir(), "wireless.json")}
			opts.SetHelperIdentity("not-a-real-credential")
			previous := &Session{driver: New(opts), hardwareHash: AndroidHardwareHash(testSerial)}
			owner := previous.helperOwner(appID, "previous-case")
			if err := previous.trackHelperOwner(owner); err != nil {
				t.Fatal(err)
			}

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				var response any
				switch r.Method + " " + r.URL.Path {
				case "GET /status":
					response = map[string]bool{"ready": true}
				case "GET /sessions":
					probes++
					if !awake || tc.unresponsive {
						mu.Unlock()
						<-r.Context().Done()
						mu.Lock()
						return
					}
					response = []any{}
					if oldAlive {
						observedOwner := owner
						if tc.foreign {
							observedOwner = strings.Repeat("b", 64)
						}
						response = []map[string]any{{"sessionId": "old-session", "capabilities": map[string]string{
							"appPackage": appID, ownerCapability: observedOwner,
						}}}
					}
				case "DELETE /session/old-session":
					deletions++
					if tc.foreign || tc.competing || tc.unresponsive {
						t.Error("deleted a session whose exclusive prior ownership was unproven")
					}
					oldAlive = false
				default:
					t.Errorf("unexpected WebDriver call %s %s", r.Method, r.URL.Path)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"value": response})
			}))
			defer server.Close()
			port := strings.TrimPrefix(server.URL, "http://127.0.0.1:")

			forwarded := false
			opts.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				mu.Lock()
				defer mu.Unlock()
				command := strings.Join(args, " ")
				switch command {
				case "forward --list":
					lines := ""
					if forwarded {
						lines += service + " tcp:" + port + " tcp:6790\n"
					}
					if tc.competing {
						lines += service + " tcp:51999 tcp:6790\n"
					}
					return []byte(lines), nil
				case "-t 41 forward tcp:0 tcp:6790":
					forwarded = true
					return []byte(port), nil
				case "-t 41 forward --remove tcp:" + port:
					forwarded = false
					return nil, nil
				case "-t 41 shell ps -A -o PID,PPID,ARGS":
					table := "PID PPID ARGS\n100 1 system_server\n"
					if oldAlive {
						table += pid + " 1333 " + serverPackage + "\n"
					}
					return []byte(table), nil
				case "-t 41 shell pidof " + serverPackage:
					if oldAlive {
						return []byte(pid), nil
					}
					return nil, ErrADB
				case "-t 41 shell cat /proc/" + pid + "/stat":
					return []byte(pid + " (" + serverPackage + ") S " + strings.Repeat("0 ", 18) + "12000\n"), nil
				case "-t 41 shell dumpsys power":
					return []byte("Display Power: state=ON\n"), nil
				case "-t 41 shell dumpsys trust":
					return []byte("User \"Owner\" (current): trustState=TRUSTED, deviceLocked=0\n"), nil
				case "-t 41 shell dumpsys window policy":
					return []byte("  KeyguardServiceDelegate\n    showing=false\n"), nil
				case "-t 41 shell dumpsys activity activities":
					if floating {
						return []byte("    topResumedActivity=ActivityRecord{a1432 u0 " + helperActivity + " t47}\n"), nil
					}
					return []byte(activities), nil
				case "-t 41 shell am start -W --activity-no-history -n '" + helperActivity + "'":
					wakes++
					awake, floating = true, true
					return []byte("Status: ok\nActivity: " + helperActivity + "\n"), nil
				case "-t 41 shell am task focus 26":
					if !floating {
						t.Error("focused the original task after the helper lost the foreground")
					}
					restores++
					floating = false
					return nil, nil
				}
				if strings.Contains(command, "force-stop") || strings.Contains(command, "kill") || strings.Contains(command, " shell input ") {
					t.Errorf("unnecessary or unsafe ADB mutation: %s", command)
				}
				return f.run(ctx, limit, exe, args...)
			}

			next, err := New(opts).Bind(ctx, service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			err = next.PrepareHelperCase(ctx, appID, "next-case")
			mu.Lock()
			probeCount, wakeCount, restoreCount, deleteCount := probes, wakes, restores, deletions
			processPresent, forwardRemaining := oldAlive, forwarded
			mu.Unlock()
			if tc.foreign || tc.competing || tc.unresponsive {
				if !errors.Is(err, errForeignHelper) || deleteCount != 0 || !processPresent || forwardRemaining {
					t.Fatalf("unsafe or unclear recovery: err=%v deleted=%d alive=%v forwarded=%v", err, deleteCount, processPresent, forwardRemaining)
				}
				if got, err := next.pendingHelperOwner(); got != owner || err != nil {
					t.Fatalf("lost signed receipt despite unverified prior session: %q %v", got, err)
				}
				if tc.competing {
					if wakeCount != 0 || restoreCount != 0 {
						t.Fatal("woke a helper with a competing forward")
					}
				} else if wakeCount != 1 || restoreCount != 1 {
					t.Fatalf("failed to restore the original task after the one allowed inspection: wakes=%d restores=%d", wakeCount, restoreCount)
				}
				return
			}
			if err != nil || wakeCount != 1 || restoreCount != 1 || deleteCount != 1 || processPresent || probeCount < 2 || forwardRemaining {
				t.Fatalf("handover err=%v wakes=%d restores=%d deleted=%d alive=%v probes=%d forwarded=%v",
					err, wakeCount, restoreCount, deleteCount, processPresent, probeCount, forwardRemaining)
			}
			if got, err := next.pendingHelperOwner(); got != "" || err != nil {
				t.Fatalf("cleared helper still owns the device: %q %v", got, err)
			}
			matches, err := next.FindAll(ctx, appID, Locator{Using: "id", Value: appID + ":id/status"})
			if err != nil || len(matches) != 1 || matches[0].Text != "已确认" {
				t.Fatalf("second case could not verify the original page: %+v %v", matches, err)
			}
			if next.TakeHelperRecoveryNote() == "" {
				t.Fatal("recovery is missing from the case report")
			}
		})
	}
}
