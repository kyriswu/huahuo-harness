package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
)

type wda74Fixture struct{}

func (wda74Fixture) Error() string { return "XCTest 74" }
func (wda74Fixture) WDADiagnostic() (string, []string) {
	return "diagnostic-test74", []string{"channel-refused", "exit-74", "untrusted-custom-content", "mac-vpn-active-after-exit"}
}
func (wda74Fixture) WDANativeErrors() []string {
	return []string{"custom-user-content:1", "NSPOSIXErrorDomain:61", "NSPOSIXErrorDomain:61", "NSURLErrorDomain:-1004"}
}

func TestWDAOnHandoffWaitRetainsCheckpointAndReplaysOneWarning(t *testing.T) {
	j := journal(step("check", "handoff"))
	j.Assignment.Job.Platform = protocol.IOS
	j.HandoffUntil = time.Now().Add(time.Minute).UnixMilli()
	dev := protocol.Device{Platform: protocol.IOS, ID: j.Assignment.HardwareHash, HardwareHash: j.Assignment.HardwareHash, Connection: "connected", ConnectionID: j.Assignment.ConnectionID}
	driver := buildDriverFixture{open: func(bool) (Session, error) { return nil, fmt.Errorf("setup: %w", wda74Fixture{}) }}
	api := &versionCloudFixture{}
	svc := Service{Store: recoveryStore(t), Cloud: api, Drivers: map[string]Driver{protocol.IOS: driver}, AppIDs: map[string]string{protocol.IOS: fixtureApp}}
	timing := protocol.LeaseTiming{ServerTime: 1000, LeaseExpiresAt: 31000}
	once, err := svc.runAssignment(t.Context(), j, dev, timing, true)
	if err != nil || once.Result != nil || once.Checkpoint != 0 || once.HandoffUntil != j.HandoffUntil || len(once.Events) != 1 || len(api.events) != 1 {
		t.Fatal(err, once, api.events)
	}
	fromDisk, err := svc.Store.Load()
	if err != nil || len(fromDisk) != 1 {
		t.Fatal(fromDisk, err)
	}
	twice, err := svc.runAssignment(t.Context(), fromDisk[0], dev, timing, true)
	if err != nil || len(twice.Events) != 1 || twice.Result != nil || twice.Checkpoint != 0 {
		t.Fatal(twice, err)
	}
	event := twice.Events[0]
	d := event.Diagnostic
	if event.Sequence != 1 || event.Kind != "warning" || event.StepID != "check" || d == nil || d.Component != "wda" || d.Code != "xctest-exit-74" || d.EvidenceID != "diagnostic-test74" || d.Stage != "open" || d.ObservedAt <= 0 || !slices.Equal(d.Signals, []string{"channel-refused", "exit-74", "mac-vpn-active-after-exit"}) || !slices.Equal(d.NativeErrors, []string{"NSPOSIXErrorDomain:61", "NSURLErrorDomain:-1004"}) {
		t.Fatal(event, d)
	}
	wire, _ := json.Marshal(api.events[0])
	if strings.Contains(string(wire), "custom") {
		t.Fatal(string(wire))
	}
}

func TestAndroidDiagnosticsFromTypedDriverFailuresAndNeutralProductAssertions(t *testing.T) {
	rows := []struct {
		err             error
		component, code string
	}{
		{errors.Join(ErrUIUnavailable, android.ErrADB), "adb", "command-failed"},
		{errors.Join(ErrSessionLost, android.ErrExtendedSessionLost), "uiautomator2", "session-lost"},
		{ErrSessionLost, "runner", "session-lost"},
		{ErrUIUnavailable, "runner", "ui-unavailable"},
	}
	for _, row := range rows {
		d, _ := classifyFailure(protocol.Android, "execute", row.err)
		if d == nil || d.Component != row.component || d.Code != row.code {
			t.Fatalf("%v: %#v", row.err, d)
		}
	}
	if d, _ := classifyFailure(protocol.Android, "execute", errMissing); d != nil {
		t.Fatal("product assertion classified as an infrastructure fault", d)
	}
}

func TestDiagnosticBudgetAndNoTelemetryOnSuccessfulExecution(t *testing.T) {
	j := journal(step("exists", "assertVisible"))
	e := Executor{Store: recoveryStore(t)}
	for i := 0; i < 2*maxCaseDiagnostics; i++ {
		_ = e.failureWarning(&j, fmt.Sprint(i), "close", errors.New("private stdout"), "")
	}
	if len(j.Events) != maxCaseDiagnostics || j.Checkpoint != 0 {
		t.Fatal(len(j.Events), j.Checkpoint)
	}
	r, err := e.Execute(context.Background(), &simulatedSession{state: map[string]string{"exists": "visible"}}, &j)
	if err != nil || r == nil || r.Verdict != "passed" || len(j.Events) != maxCaseDiagnostics+2 || j.Events[maxCaseDiagnostics].Kind != "started" || j.Events[maxCaseDiagnostics+1].Kind != "step" {
		t.Fatal(r, err, j.Events)
	}
}

type diagnosticReplayCloud struct {
	Cloud
	attempts []protocol.Event
}

func (c *diagnosticReplayCloud) Event(_ context.Context, _ protocol.Lease, event protocol.Event) error {
	c.attempts = append(c.attempts, event)
	if len(c.attempts) == 1 {
		return context.DeadlineExceeded
	}
	return nil
}

func TestUnfinishedRunRetriesOriginalDiagnosticWithSameSequence(t *testing.T) {
	j := journal(step("wait-for-human", "handoff"))
	j.HandoffUntil = time.Now().Add(time.Minute).UnixMilli()
	exec := Executor{Store: recoveryStore(t)}
	if err := exec.failureWarning(&j, "wait-for-human", "open", android.ErrADB, ""); err != nil {
		t.Fatal(err)
	}
	open := map[string]Journal{j.Assignment.Job.RunID: j}
	api := &diagnosticReplayCloud{}
	svc := Service{Cloud: api, Store: exec.Store}
	published := map[string]int{}
	reported := map[string]bool{}
	for i := 0; i < 3; i++ {
		if err := svc.reportFinished(t.Context(), open, published, reported, nil); err != nil {
			t.Fatal(err)
		}
	}
	if len(api.attempts) != 2 || api.attempts[0].Sequence != 1 || api.attempts[1].Sequence != 1 || api.attempts[0].Diagnostic.ObservedAt != api.attempts[1].Diagnostic.ObservedAt || published[j.Assignment.Job.RunID] != 1 || len(reported) != 0 || open[j.Assignment.Job.RunID].HandoffUntil != j.HandoffUntil {
		t.Fatal(api.attempts, published, reported)
	}
}
