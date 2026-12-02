package android

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
)

// A user may leave the AUT at either side of the floating helper activity.
// Record every command that could change the screen to detect unintended input.
func TestFrozenHelperWakeKeepsTheVerifiedForegroundAndSession(t *testing.T) {
	const helperPID = "18697"
	const floating = serverPackage + "/androidx.test.core.app.InstrumentationActivityInvoker$EmptyFloatingActivity"
	const original = appID + "/.MainActivity"
	const foreign = "com.android.settings/.Settings"
	for _, tc := range []struct {
		name    string
		want    []string
		success bool
	}{
		{"verified helper", []string{"start helper", "focus task"}, true},
		{"wrong owner", nil, false},
		{"no remembered session", nil, false},
		{"different recorded pid", nil, false},
		{"two owners", nil, false},
		{"freezer reports zero", []string{"start helper", "focus task"}, true},
		{"detached launcher", []string{"start helper", "focus task"}, true},
		{"freezer unavailable", []string{"start helper", "focus task"}, true},
		{"one slow read on healthy session", nil, false},
		{"foreign live session", nil, false},
		{"changed device", nil, false},
		{"replaced pid", nil, false},
		{"locked", nil, false},
		{"locked during", []string{"start helper"}, false},
		{"foreign before", nil, false},
		{"foreign during", []string{"start helper"}, false},
		{"other helper activity", []string{"start helper"}, false},
		{"restore failed", []string{"start helper", "focus task"}, false},
		{"still unresponsive", []string{"start helper", "focus task"}, false},
		{"replaced session after wake", []string{"start helper", "focus task"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex // ScreenPower reads three services concurrently.
			front := original
			if tc.name == "foreign before" {
				front = foreign
			}
			owner := ""
			var writes []string
			frozen := tc.name != "freezer reports zero"
			pidReads := 0
			f := fixture{serial: testSerial}
			d := New(Options{ADBPath: "adb-fixture", NodeID: "mac", Run: func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				mu.Lock()
				defer mu.Unlock()
				cmd := strings.Join(args, " ")
				switch cmd {
				case "-t 41 shell ps -A -o PID,PPID,ARGS":
					process := func(pid, tag string) string {
						return fmt.Sprintf("%s 1 app_process /system/bin com.android.commands.am.Am instrument -w -e disableAnalytics true -e "+ownerCapability+" %s %s\n", pid, tag, instrument)
					}
					tag := owner
					if tc.name == "wrong owner" {
						tag = strings.Repeat("b", 64)
					}
					rows := "PID PPID ARGS\n" + process("28053", tag) + helperPID + " 1333 " + serverPackage + "\n"
					if tc.name == "two owners" {
						rows += process("28054", strings.Repeat("c", 64))
					}
					return []byte(rows), nil
				case "-t 41 shell pidof " + serverPackage:
					pidReads++
					if tc.name == "replaced pid" && pidReads >= 2 {
						return []byte("12000"), nil
					}
					return []byte(helperPID + "\n"), nil
				case "-t 41 shell cat /proc/" + helperPID + "/cgroup":
					return []byte("0::/apps/uid_10337/pid_18697"), nil
				case "-t 41 shell cat /sys/fs/cgroup/apps/uid_10337/pid_18697/cgroup.events":
					if tc.name == "freezer unavailable" {
						return nil, errors.New("permission denied")
					}
					if frozen {
						return []byte("populated 1\nfrozen 1\n"), nil
					}
					return []byte("populated 1\nfrozen 0\n"), nil
				case "-t 41 shell dumpsys power":
					return []byte("Display Power: state=ON\n"), nil
				case "-t 41 shell dumpsys window policy":
					return []byte(fmt.Sprintf("  KeyguardServiceDelegate\n    showing=%t\n", tc.name == "locked" || tc.name == "locked during" && len(writes) > 0)), nil
				case "-t 41 shell dumpsys trust":
					return []byte("User \"Owner\" (current): trustState=TRUSTED, deviceLocked=0\n"), nil
				case "-t 41 shell dumpsys activity activities":
					task := "t42"
					if front != original {
						task = "t55"
					}
					return []byte("    topResumedActivity=ActivityRecord{7ce90 u0 " + front + " " + task + "}\n"), nil
				}
				switch {
				case strings.HasPrefix(cmd, "-t 41 shell am start "):
					if cmd != "-t 41 shell am start -W --activity-no-history -n '"+floating+"'" {
						t.Errorf("unsafely formatted helper activity %q", cmd)
						return nil, errors.New("invalid command")
					}
					writes = append(writes, "start helper")
					front = floating
					frozen = tc.name == "still unresponsive"
					if tc.name == "foreign during" {
						front = foreign
					}
					if tc.name == "other helper activity" {
						front = serverPackage + "/.DifferentActivity"
					}
					return []byte("Starting: Intent { cmp=" + floating + " }\nStatus: ok\nActivity: " + floating + "\nComplete\n"), nil
				case cmd == "-t 41 shell am task focus 42":
					if front != floating {
						t.Errorf("restored task over %q", front)
					}
					writes = append(writes, "focus task")
					if tc.name != "restore failed" {
						front = original
					}
					return nil, nil
				case strings.Contains(cmd, " shell input ") || strings.Contains(cmd, "force-stop") || strings.Contains(cmd, " shell am instrument") || strings.Contains(cmd, " install "):
					writes = append(writes, cmd)
					return nil, errors.New("unexpected mutation")
				}
				return f.run(ctx, limit, exe, args...)
			}})
			d.options.SetHelperIdentity("only a fixture credential")
			s, err := d.Bind(context.Background(), service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			owner = s.helperOwner(appID, "run-1")
			switch tc.name {
			case "no remembered session":
			case "different recorded pid":
				s.rememberHelper(owner, "17000", "expected-id")
			default:
				s.rememberHelper(owner, helperPID, "expected-id")
			}
			if tc.name == "changed device" {
				f.serial = "different-phone"
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				awake := len(writes) > 0 && tc.name != "still unresponsive"
				switch r.Method + " " + r.URL.Path {
				case "GET /session/expected-id/source":
					if tc.name == "detached launcher" && !awake {
						conn, _, _ := w.(http.Hijacker).Hijack()
						conn.Close()
						return
					}
					if awake {
						_ = json.NewEncoder(w).Encode(map[string]string{"value": "fresh page"})
						return
					}
				case "GET /sessions":
					if awake || tc.name == "one slow read on healthy session" || tc.name == "foreign live session" {
						id := "expected-id"
						if tc.name == "foreign live session" || tc.name == "replaced session after wake" {
							id = "another-session"
						}
						_ = json.NewEncoder(w).Encode(map[string]any{"value": []any{map[string]any{
							"id": id, "capabilities": map[string]string{ownerCapability: owner, "appPackage": appID},
						}}})
						return
					}
				default:
					t.Errorf("unexpected HTTP command %s %s", r.Method, r.URL.Path)
				}
				http.Error(w, "unavailable", http.StatusServiceUnavailable)
			}))
			defer server.Close()
			s.caseOwner = owner
			s.extended = &extendedUI{app: appID, owner: owner, pid: helperPID, id: "expected-id", managed: true, client: server.Client(), url: server.URL}
			if tc.name == "detached launcher" {
				s.extended.exited = make(chan struct{})
				close(s.extended.exited)
			}
			var page string
			err = s.readHelper(context.Background(), "GET", "/session/expected-id/source", nil, &page)
			if (err == nil) != tc.success || !slices.Equal(writes, tc.want) {
				t.Fatalf("writes=%v want=%v err=%v", writes, tc.want, err)
			}
			if tc.success && (front != original || page != "fresh page" || s.TakeHelperRecoveryNote() == "") {
				t.Fatalf("reported recovery without reading the original page: %q %q", front, page)
			}
		})
	}
}
