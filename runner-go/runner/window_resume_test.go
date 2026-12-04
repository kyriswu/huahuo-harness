package runner

import (
	"context"
	"reflect"
	"slices"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func iosWindowCheckpoint(t *testing.T) (Journal, Service, protocol.Device, *checkpointAPI) {
	t.Helper()
	j := journal(step("earlier", "assertVisible"), step("remaining", "assertVisible"))
	j.Checkpoint = 1
	j.Assignment.Job.Platform = protocol.IOS
	j.Events = []protocol.Event{{Kind: "started", Sequence: 1, Message: "Started"},
		{Kind: "step", Sequence: 2, StepID: "earlier", Message: "Step completed."}}
	d := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, Connection: "connected",
		ConnectionID: j.Assignment.ConnectionID, Platform: protocol.IOS, DebugTransport: "wireless"}
	api := &checkpointAPI{}
	s := Service{Store: recoveryStore(t), AppIDs: map[string]string{protocol.IOS: fixtureApp}, Cloud: api, Drivers: map[string]Driver{}}
	if err := s.pauseCheckpoint(&j, "disconnected"); err != nil {
		t.Fatal(err)
	}
	if err := s.checkpointRestored(&j, false); err != nil {
		t.Fatal(err)
	}
	return j, s, d, api
}

func TestIOSWindowRecoveryRetriesOnOriginalCheckpointAfterRestart(t *testing.T) {
	j, s, d, api := iosWindowCheckpoint(t)
	deadline := j.WindowRecoveryUntil
	if j.PausedFor != "window" || deadline <= time.Now().UnixMilli() {
		t.Fatalf("missing durable window gate: %+v", j)
	}
	var published, opens int
	phone := &simulatedSession{state: map[string]string{targetWindowLocator.Value: "window", "remaining": "visible"}}
	s.Drivers[protocol.IOS] = buildDriverFixture{open: func(launch bool) (Session, error) {
		opens++
		if launch || api.receipts[len(api.receipts)-1].Message != windowPendingMessage {
			t.Fatal("recovery started before connection receipt, or relaunched app", launch, api.receipts)
		}
		if opens == 1 {
			return nil, context.DeadlineExceeded
		}
		return phone, nil
	}}
	j, err := s.executeAssignment(context.Background(), j, d, true, &published)
	if err != nil || j.Result != nil || j.Checkpoint != 1 || j.PausedFor != "window" || len(phone.finds) != 0 {
		t.Fatal("a temporary WDA timeout consumed the checkpoint", err, j)
	}
	saved, err := s.Store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatal(err, saved)
	}
	j = saved[0]
	if err := s.checkpointRestored(&j, false); err != nil || j.WindowRecoveryUntil != deadline || len(j.Events) != 4 {
		t.Fatal("reset deadline or duplicate reconnect after restart", err, j)
	}
	j, err = s.executeAssignment(context.Background(), j, d, true, &published)
	if err != nil || j.Result == nil || j.Result.Verdict != "passed" || j.Checkpoint != 2 || j.WindowRecoveryUntil != 0 ||
		!reflect.DeepEqual(phone.finds, []string{targetWindowLocator.Value, "remaining"}) || len(phone.taps) != 0 {
		t.Fatal(err, j.Result, j.Checkpoint, phone)
	}
	if len(api.receipts) != 6 || api.receipts[4].Message != windowRestoredMessage || api.receipts[4].Kind != "recovery" ||
		api.receipts[4].StepID != "remaining" || api.receipts[5].StepID != "remaining" || api.receipts[5].Kind != "step" {
		t.Fatal("out-of-order checkpoint observations", api.receipts)
	}
}

type windowLosesFocus struct {
	*simulatedSession
	reads int
}

func (s *windowLosesFocus) Foreground(_ context.Context) (string, error) {
	s.reads++
	if s.reads > 1 {
		return "com.apple.springboard", nil
	}
	return fixtureApp, nil
}

func TestIOSWindowRecoveryDoesNotAdvanceOnEmptyOrForeignWindow(t *testing.T) {
	for _, foreign := range []bool{false, true} {
		j, s, d, api := iosWindowCheckpoint(t)
		var published int
		phone := &simulatedSession{state: map[string]string{"remaining": "visible"}}
		var session Session = phone
		if foreign {
			phone.state[targetWindowLocator.Value] = "window"
			session = &windowLosesFocus{simulatedSession: phone}
		}
		s.Drivers[protocol.IOS] = buildDriverFixture{open: func(bool) (Session, error) { return session, nil }}
		j.WindowRecoveryUntil = time.Now().Add(100 * time.Millisecond).UnixMilli()
		j, err := s.executeAssignment(context.Background(), j, d, true, &published)
		if err != nil || j.Result == nil || j.Result.Verdict != "blocked" || j.Result.StepID != "remaining" ||
			j.Checkpoint != 1 || j.PausedFor != "window" || !slices.Equal(phone.finds, []string{targetWindowLocator.Value}) {
			t.Fatal(foreign, j.Result, j, phone, err)
		}
		for _, e := range api.receipts {
			if e.Message == windowRestoredMessage || e.Kind == "step" && e.StepID == "remaining" {
				t.Fatal("claimed readiness for an empty or foreign window", foreign, e)
			}
		}
	}
}

func TestIOSRecoveredWindowPreservesPendingTapReceipt(t *testing.T) {
	j, s, d, _ := iosWindowCheckpoint(t)
	save := step("remaining", "tap")
	save.After = &protocol.Locator{Using: "id", Value: "saved"}
	j.Assignment.Job.Steps[1] = save
	j.PendingStep, j.PendingTapProof = save.ID, true
	phone := &simulatedSession{state: map[string]string{targetWindowLocator.Value: "window", "saved": "Ready"}}
	s.Drivers[protocol.IOS] = buildDriverFixture{open: func(bool) (Session, error) { return phone, nil }}
	var published int
	j, err := s.executeAssignment(t.Context(), j, d, true, &published)
	if err != nil || j.Result == nil || j.Result.Verdict != "passed" || j.Checkpoint != 2 || len(phone.taps) != 0 ||
		!slices.Equal(phone.finds, []string{targetWindowLocator.Value, "saved"}) {
		t.Fatal("window confirmation must only resume the original pending postcondition", j.Result, err, phone)
	}
}

type temporaryWDA503 string

func (e temporaryWDA503) Error() string             { return string(e) }
func (e temporaryWDA503) WDARecoveryReason() string { return string(e) }
func (e temporaryWDA503) Unwrap() error             { return ErrSessionLost }

type interruptedWindow struct {
	*simulatedSession
	failures int
}

func (s *interruptedWindow) Find(ctx context.Context, loc protocol.Locator) ([]Element, error) {
	if loc == targetWindowLocator && s.failures > 0 {
		s.failures--
		return nil, temporaryWDA503("WDA 读取界面遇到 HTTP 503，助手等待本机 WDA 响应超时。")
	}
	return s.simulatedSession.Find(ctx, loc)
}

func TestWDA503SessionAndWindowRecoverAtPendingTap(t *testing.T) {
	j, s, d, _ := iosWindowCheckpoint(t)
	save := step("remaining", "tap")
	save.After = &protocol.Locator{Using: "id", Value: "saved"}
	j.Assignment.Job.Steps[1] = save
	j.PendingStep, j.PendingTapProof = save.ID, true
	deadline := j.WindowRecoveryUntil
	phone := &interruptedWindow{simulatedSession: &simulatedSession{state: map[string]string{targetWindowLocator.Value: "window", "saved": "visible"}}, failures: 1}
	calls, published := 0, 0
	s.Drivers[protocol.IOS] = buildDriverFixture{open: func(launch bool) (Session, error) {
		calls++
		if launch {
			t.Fatal("resumed pending mutation relaunched the app")
		}
		if calls <= 2 {
			return nil, temporaryWDA503("WDA 创建会话遇到 HTTP 503，响应未提供底层原因。")
		}
		return phone, nil
	}}
	for i := 0; i < 3; i++ {
		out, err := s.executeAssignment(t.Context(), j, d, true, &published)
		if err != nil {
			t.Fatal(err)
		}
		if i < 2 && (out.Result != nil || out.Checkpoint != 1 || out.WindowRecoveryUntil != deadline || out.PendingStep != save.ID) {
			t.Fatal("lost pending checkpoint", out)
		}
		stored, err := s.Store.Load()
		if err != nil || len(stored) != 1 {
			t.Fatal(err, stored)
		}
		j = stored[0]
	}
	var diagnostics int
	for _, e := range j.Events {
		if e.Diagnostic != nil && e.Diagnostic.Code == "session-lost" {
			diagnostics++
		}
	}
	if diagnostics != 2 || j.Result == nil || j.Result.Verdict != "passed" || j.Checkpoint != 2 || len(phone.taps) != 0 {
		t.Fatal(j, phone.taps)
	}
}
func TestWDA503FirstOpenPreservesLaunchAndDeadline(t *testing.T) {
	j, s, d, _ := iosWindowCheckpoint(t)
	j.Checkpoint, j.Events, j.WindowRecoveryUntil, j.PausedFor = 0, nil, 0, ""
	published, calls := 0, 0
	phone := &simulatedSession{state: map[string]string{targetWindowLocator.Value: "window", "earlier": "visible", "remaining": "visible"}}
	s.Drivers[protocol.IOS] = buildDriverFixture{open: func(launch bool) (Session, error) {
		calls++
		if !launch {
			t.Fatal("original launch lost")
		}
		if calls == 1 {
			return nil, temporaryWDA503("WDA 创建会话遇到 HTTP 503。")
		}
		return phone, nil
	}}
	j, err := s.executeAssignment(t.Context(), j, d, false, &published)
	if err != nil || j.Result != nil || !j.InitialWindowLaunch || j.WindowRecoveryUntil == 0 {
		t.Fatal(j, err)
	}
	expired := j
	expired.WindowRecoveryUntil = time.Now().Add(-time.Second).UnixMilli()
	expired, err = s.executeAssignment(t.Context(), expired, d, true, &published)
	if err != nil || calls != 1 || expired.Result == nil || expired.Result.Verdict != "blocked" {
		t.Fatal(expired, err, calls)
	}
	j, err = s.executeAssignment(t.Context(), j, d, true, &published)
	if err != nil || calls != 2 || j.InitialWindowLaunch || j.Result == nil || j.Result.Verdict != "passed" {
		t.Fatal(j, err, calls)
	}
	if !slices.ContainsFunc(j.Events, func(e protocol.Event) bool { return e.Kind == "started" }) {
		t.Fatal("missing started event", j.Events)
	}

}

func TestRepeatedWindow503StopsAtDurableDeadline(t *testing.T) {
	j, s, d, _ := iosWindowCheckpoint(t)
	until := time.Now().Add(150 * time.Millisecond).UnixMilli()
	j.WindowRecoveryUntil = until
	phone := &interruptedWindow{simulatedSession: &simulatedSession{}, failures: 100}
	s.Drivers[protocol.IOS] = buildDriverFixture{open: func(bool) (Session, error) { return phone, nil }}
	published := 0
	j, err := s.executeAssignment(t.Context(), j, d, true, &published)
	if err != nil || j.Result == nil || j.Result.Verdict != "blocked" || j.Checkpoint != 1 || j.WindowRecoveryUntil != until || len(phone.taps) != 0 {
		t.Fatal(err, j, phone)
	}
	if !slices.ContainsFunc(j.Events, func(e protocol.Event) bool {
		return e.Diagnostic != nil && e.Message == temporaryWDA503("WDA 读取界面遇到 HTTP 503，助手等待本机 WDA 响应超时。").Error()
	}) {
		t.Fatal("lost the concrete last recovery reason", j.Events)
	}
}

type cancelledDuringCleanup struct {
	*simulatedSession
	cancel context.CancelFunc
}

func (s *cancelledDuringCleanup) Find(context.Context, protocol.Locator) ([]Element, error) {
	return nil, temporaryWDA503("WDA 读取界面遇到 HTTP 503，响应未提供底层原因。")
}
func (s *cancelledDuringCleanup) Close(context.Context) error { s.cancel(); return nil }

func TestWDA503WithGrantCancelledDuringCleanupKeepsCheckpoint(t *testing.T) {
	j, s, d, _ := iosWindowCheckpoint(t)
	j.PausedFor, j.WindowRecoveryUntil = "", 0
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	phone := &cancelledDuringCleanup{&simulatedSession{}, cancel}
	s.Drivers[protocol.IOS] = buildDriverFixture{open: func(bool) (Session, error) { return phone, nil }}
	cursor := 0
	j, err := s.executeAssignment(ctx, j, d, true, &cursor)
	if err != nil || j.Result != nil || j.Checkpoint != 1 || j.WindowRecoveryUntil <= time.Now().UnixMilli() {
		t.Fatal("lost recoverable checkpoint on grant cancellation", j, err)
	}
}
