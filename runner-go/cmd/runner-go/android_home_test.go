package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

// Only the ADB process is simulated. Both hierarchy foreground guards, dialog
// inspection, the driver adapter and the checkpoint executor are production code.
func TestAndroidHomeDuringDialogAndTargetHierarchy(t *testing.T) {
	const app = "com.example.flower"
	const route = "adb-serial123-abc._adb-tls-connect._tcp"
	const serial = "serial123"
	for _, tc := range []struct {
		name         string
		inspect      bool
		kind, prefix string
	}{
		{"home_dialog", true, "recovery", "Android 应用切后台"},
		{"home_tree", false, "recovery", "Android 应用切后台"},
		{"force_stop", false, "warning", "Android 应用进程已退出"},
		{"unknown", true, "warning", "Android 应用进程状态未知"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			front := app
			dumps, reactivations := 0, 0
			raw := android.New(android.Options{Run: func(_ context.Context, _ int, _ string, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "devices -l":
					return []byte("List of devices attached\n" + route + " device model:fixture transport_id:41\n"), nil
				case "-t 41 shell getprop ro.serialno":
					return []byte(serial), nil
				case "-t 41 shell date +%Y-%m-%dT%H:%M:%S && pidof " + app:
					if tc.name == "unknown" || tc.name == "force_stop" && front != app {
						return nil, errors.New("no PID")
					}
					if tc.name == "force_stop" && reactivations > 0 {
						return []byte("2026-11-29T12:00:09\n456"), nil
					}
					return []byte("2026-11-29T12:00:00\n123"), nil
				case "-t 41 shell dumpsys activity exit-info " + app:
					return []byte("ApplicationExitInfo #0:\n timestamp=2026-11-29 12:00:04.123 pid=123 user=0 process=" + app + " reason=10 (USER REQUESTED)"), nil
				case "-t 41 shell dumpsys activity activities":
					return []byte(" topResumedActivity=ActivityRecord{01 u0 " + front + "/.Home t1}\n"), nil
				case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
					dumps++
					if dumps == 1 {
						front = "com.android.launcher"
					}
					return []byte(`<hierarchy><node package="` + app + `" resource-id="` + app + `:id/title" text="login" bounds="[0,0][40,50]"/></hierarchy>`), nil
				case "-t 41 shell dumpsys power":
					return []byte("Display Power: state=ON\n"), nil
				case "-t 41 shell dumpsys trust":
					return nil, nil
				case "-t 41 shell dumpsys window policy":
					return []byte(" KeyguardServiceDelegate:\n  showing=false\n"), nil
				case "-t 41 shell cmd package resolve-activity --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER " + app:
					return []byte(app + "/.Home"), nil
				case "-t 41 shell am start -W -n " + app + "/.Home":
					front = app
					reactivations++
					if tc.name == "force_stop" {
						return []byte("Status: ok\nLaunchState: COLD\n"), nil
					}
					return []byte("Status: ok\nLaunchState: HOT\n"), nil
				default:
					return nil, fmt.Errorf("unexpected ADB call %q", args)
				}
			}})
			hash := android.AndroidHardwareHash(serial)
			ctx := context.Background()
			d := androidDriver{raw}
			session, err := d.Open(ctx, protocol.Device{ConnectionID: route, HardwareHash: hash}, app, false)
			if err != nil {
				t.Fatal(err)
			}
			job := protocol.Job{RunID: "run-home", CaseID: "case-home", AppID: app, Platform: protocol.Android,
				Steps:    []protocol.Step{{ID: "read-checkpoint", Action: "assertVisible", Target: protocol.Locator{Using: "id", Value: "title"}, TimeoutMs: 100}},
				Recovery: protocol.Recovery{Reactivate: true, MaxAttempts: 2}}
			if err := session.(*androidSession).PrepareCase(ctx, job, tc.inspect); err != nil {
				t.Fatal(err)
			}
			j := runner.Journal{Assignment: protocol.Assignment{Job: job, DeviceID: hash, HardwareHash: hash, ConnectionID: route, LeaseToken: "392da001-1d1b-4bae-a731-afccd3137132"}}
			store, err := runner.NewJournalStore(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			result, err := (runner.Executor{Store: store}).Execute(ctx, session, &j)
			if err != nil || result == nil || result.Verdict != "passed" || reactivations != 1 || j.Checkpoint != 1 {
				t.Fatalf("result=%v err=%v reactivated=%d events=%v", result, err, reactivations, j.Events)
			}
			recovery := 0
			for _, e := range j.Events {
				if e.Kind == tc.kind && e.StepID == "read-checkpoint" && strings.HasPrefix(e.Message, tc.prefix) {
					if tc.name == "force_stop" && !strings.Contains(e.Message, "用户请求结束") {
						t.Fatal(e.Message)
					}
					recovery++
				}
			}
			if recovery != 1 {
				t.Fatal(j.Events)
			}
			if err := mapAndroidReadError(android.ErrForeground); !errors.Is(err, runner.ErrAppNotForeground) || errors.Is(err, runner.ErrUIUnavailable) {
				t.Fatal(err)
			}
		})
	}
}
