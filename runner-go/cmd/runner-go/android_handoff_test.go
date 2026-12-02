package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

func TestAndroidHandoffRunsBeforeLaterComplexSelectorStartsItsHelper(t *testing.T) {
	const app, serial, node, runID = "com.example.tasks", "TEST1234", "runner-test", "filter-case"
	hash := android.AndroidHardwareHash(serial)
	token := "test credential"
	key := hmac.New(sha256.New, []byte(token))
	fmt.Fprintf(key, "huahuo/uia2/node/v1\x00%s", node)
	marker := hmac.New(sha256.New, key.Sum(nil))
	fmt.Fprintf(marker, "%s\x00%s\x00%s", hash, runID, app)
	owner := hex.EncodeToString(marker.Sum(nil))
	mux := http.NewServeMux()
	reply := func(pattern string, value any) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"value": value})
		})
	}
	reply("GET /status", map[string]bool{"ready": true})
	reply("GET /sessions", []any{map[string]any{"id": "fixture", "capabilities": map[string]string{"appPackage": app, "huahuo:runnerOwner": owner}}})
	reply("POST /session/fixture/appium/settings", nil)
	reply("POST /session/fixture/elements", []any{map[string]string{"ELEMENT": "item"}})
	reply("GET /session/fixture/element/item/attribute/package", app)
	reply("GET /session/fixture/element/item/rect", map[string]int{"x": 1, "y": 1, "width": 30, "height": 30})
	reply("GET /session/fixture/element/item/attribute/displayed", "true")
	reply("GET /session/fixture/element/item/attribute/enabled", "true")
	reply("GET /session/fixture/element/item/text", "已完成条目")
	reply("DELETE /session/fixture", nil)
	helper := httptest.NewServer(mux)
	defer helper.Close()
	_, port, _ := strings.Cut(strings.TrimPrefix(helper.URL, "http://"), ":")

	currentFilter := "全部"
	helperStarts := 0
	inputs := 0
	options := android.Options{ADBPath: "adb-fixture", NodeID: node}
	options.SetHelperIdentity(token)
	options.Run = func(ctx context.Context, _ int, _ string, args ...string) ([]byte, error) {
		switch command := strings.Join(args, " "); command {
		case "devices -l":
			return []byte("List of devices attached\n" + serial + " device usb:1 transport_id:41\n"), nil
		case "-t 41 shell ps -A -o PID,PPID,ARGS":
			return []byte("PID PPID ARGS\n"), nil
		case "-t 41 shell getprop ro.serialno":
			return []byte(serial + "\n"), nil
		case "-t 41 shell dumpsys activity activities":
			return []byte("topResumedActivity=ActivityRecord{av u0 " + app + "/.MainActivity t1}\n"), nil
		case "-t 41 shell dumpsys power":
			return []byte("Display Power: state=ON\n"), nil
		case "-t 41 shell dumpsys trust":
			return []byte("User (current): deviceLocked=0\n"), nil
		case "-t 41 shell dumpsys window policy":
			return []byte("KeyguardServiceDelegate\n  showing=false\n"), nil
		case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
			return []byte(fmt.Sprintf(`<hierarchy><node package="%s" resource-id="title" text="任务列表" bounds="[0,0][100,50]"/><node package="%s" resource-id="filter" text="%s" bounds="[0,60][100,100]"/></hierarchy>`, app, app, currentFilter)), nil
		case "-t 41 shell pm list instrumentation io.appium.uiautomator2.server":
			return []byte("instrumentation:io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner (target=io.appium.uiautomator2.server)"), nil
		case "-t 41 shell pm list packages io.appium.uiautomator2.server":
			return []byte("package:io.appium.uiautomator2.server"), nil
		case "-t 41 forward tcp:0 tcp:6790":
			helperStarts++
			return []byte(port), nil
		case "-t 41 shell pidof io.appium.uiautomator2.server":
			return []byte("1000"), nil
		case "-t 41 forward --remove tcp:" + port:
			return nil, nil
		default:
			if strings.Contains(command, "input") {
				inputs++
			}
			return nil, fmt.Errorf("unexpected ADB command %q", command)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	session, err := android.New(options).Bind(ctx, serial, hash)
	if err != nil {
		t.Fatal(err)
	}
	phone := &androidSession{Session: session, appID: app}
	want := "仅显示已完成"
	j := runner.Journal{Assignment: protocol.Assignment{Job: protocol.Job{
		RunID: runID, CaseID: "list-filter", AppID: app, Platform: protocol.Android, Steps: []protocol.Step{
			{ID: "title", Action: "assertVisible", TimeoutMs: 1500, Target: protocol.Locator{Using: "id", Value: "title"}},
			{ID: "filter", Action: "handoff", Prompt: "请将任务列表切到仅显示已完成。", WaitMs: 8000,
				Target:       protocol.Locator{Using: "xpath", Value: `//*[@text='仅显示已完成' or @content-desc='仅显示已完成'][count(//*[@text='仅显示已完成' or @content-desc='仅显示已完成'])=1]`},
				ExpectedText: &want},
			{ID: "list", Action: "assertVisible", TimeoutMs: 2000, Target: protocol.Locator{Using: "xpath", Value: `//*[@resource-id="list"]//*[@text="已完成条目"]`}},
		},
	}, DeviceID: hash, HardwareHash: hash, ConnectionID: serial, LeaseToken: "392da001-1d1b-4bae-a731-afccd3137132"}}
	if err := phone.PrepareCase(ctx, j.Assignment.Job, false); err != nil {
		t.Fatal(err)
	}
	if helperStarts != 0 {
		t.Fatal("a future complex selector started its helper before the first step")
	}
	store, err := runner.NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var modes []string
	executor := runner.Executor{Store: store, Handoff: func(_ context.Context, step, mode string) (protocol.Handoff, int64, error) {
		if step != "filter" || j.Checkpoint != 1 || helperStarts != 0 {
			t.Fatalf("unexpected waiting checkpoint %s/%d, helper starts %d", step, j.Checkpoint, helperStarts)
		}
		modes = append(modes, mode)
		state := "waiting"
		if mode == "open" {
			currentFilter = want // Represents the operator finishing the on-screen action.
		} else if mode == "observe" {
			state = "completed"
		} else {
			t.Fatalf("unexpected request action %q", mode)
		}
		return protocol.Handoff{RequestID: "6fa3159b-7624-4727-bdab-20cbf1900474", StepID: step, RunID: runID, CaseID: "list-filter",
			DeviceID: hash, State: state, ExpiresAt: j.HandoffUntil}, time.Now().UnixMilli(), nil
	}}
	result, err := executor.Execute(ctx, phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 3 || !slices.Equal(modes, []string{"open", "observe"}) ||
		helperStarts != 1 || inputs != 0 {
		t.Fatalf("result=%+v error=%v checkpoint=%d handoff=%v helper starts=%d input count=%d", result, err, j.Checkpoint, modes, helperStarts, inputs)
	}
	if err := phone.Close(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestAndroidHandoffFrameUsesOneTreeAndRejectsObscuredProof(t *testing.T) {
	const app, serial = "com.example.tasks", "TEST1234"
	hash := android.AndroidHardwareHash(serial)
	locator := protocol.Locator{Using: "id", Value: "done"}
	for _, tc := range []struct {
		name, overlay          string
		lockAfter, switchAfter bool
		want                   error
	}{
		{name: "unobscured"},
		{name: "permission over target", overlay: `<node package="com.android.permissioncontroller" text="Allow?" bounds="[0,10][100,90]"/>`, want: runner.ErrSeparateObservation},
		{name: "app dialog over target", overlay: `<node package="com.example.tasks" resource-id="android:id/parentPanel" bounds="[0,0][100,100]"/>`, want: runner.ErrSeparateObservation},
		{name: "lock during read", lockAfter: true, want: runner.ErrUIUnavailable},
		{name: "switch apps during read", switchAfter: true, want: runner.ErrSeparateObservation},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dumps atomic.Int32
			raw := android.New(android.Options{ADBPath: "adb-fixture", Run: func(_ context.Context, _ int, _ string, args ...string) ([]byte, error) {
				switch cmd := strings.Join(args, " "); cmd {
				case "devices -l":
					return []byte("List of devices attached\n" + serial + " device usb:1 transport_id:41\n"), nil
				case "-t 41 shell getprop ro.serialno":
					return []byte(serial + "\n"), nil
				case "-t 41 shell dumpsys activity activities":
					foreground := app
					if tc.switchAfter && dumps.Load() > 0 {
						foreground = "com.example.other"
					}
					return []byte("topResumedActivity=ActivityRecord{av u0 " + foreground + "/.MainActivity t1}\n"), nil
				case "-t 41 shell dumpsys power":
					return []byte("Display Power: state=ON\n"), nil
				case "-t 41 shell dumpsys trust":
					return []byte("User (current): deviceLocked=0\n"), nil
				case "-t 41 shell dumpsys window policy":
					if tc.lockAfter && dumps.Load() > 0 {
						return []byte("KeyguardServiceDelegate\n  showing=true\n"), nil
					}
					return []byte("KeyguardServiceDelegate\n  showing=false\n"), nil
				case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
					dumps.Add(1)
					return []byte(`<hierarchy><node package="com.example.tasks" resource-id="done" text="完成" bounds="[0,20][100,40]"/>` + tc.overlay + "</hierarchy>"), nil
				default:
					return nil, fmt.Errorf("unexpected adb command %q", cmd)
				}
			}})
			s, err := raw.Bind(t.Context(), serial, hash)
			if err != nil {
				t.Fatal(err)
			}
			phone := &androidSession{Session: s, appID: app}
			elements, layout, err := phone.ReadHandoffFrame(t.Context(), locator, nil, "case")
			if !errors.Is(err, tc.want) || dumps.Load() != 1 {
				t.Fatalf("dumps=%d, error=%v, want %v", dumps.Load(), err, tc.want)
			}
			if tc.want == nil {
				if len(elements) != 1 || elements[0].Text != "完成" || layout == nil || len(layout.Marks) == 0 {
					t.Fatalf("elements=%+v, layout=%+v", elements, layout)
				}
			} else if len(elements) != 0 || layout != nil {
				t.Fatal("obscured frame was accepted as proof")
			}
		})
	}
}
