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
