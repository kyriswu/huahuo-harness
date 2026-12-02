package runner

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type helperNoteSession struct {
	checkpointSetupSession
	note  string
	taken int
}

func (s *helperNoteSession) TakeHelperRecoveryNote() string {
	s.taken++
	note := s.note
	s.note = ""
	return note
}

func TestSetupPublishesOnlyConfirmedHelperRecoveryAtCurrentStep(t *testing.T) {
	const receipt = "已唤醒本次用例的辅助会话，并验证会话已响应。"
	for _, tc := range []struct {
		name     string
		note     string
		setupErr error
		retry    bool
		events   []string
		verdict  string
	}{
		{"normal startup", "", nil, false, []string{"started", "step"}, "passed"},
		{"helper actually recovered", receipt, nil, false, []string{"started", "recovery", "step"}, "passed"},
		{"setup failed", receipt, errors.New("setup unsuccessful"), false, []string{"warning"}, "blocked"},
		{"concrete receipt after retry", receipt, nil, true, []string{"warning", "recovery", "step"}, "passed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			j := journal(step("read", "assertVisible"))
			if tc.retry {
				j = journal(step("previous", "tap"), step("read", "assertVisible"))
				j.Assignment.Job.Steps[0].After = &j.Assignment.Job.Steps[1].Target
				j.Checkpoint = 1
				j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: "previous", Message: "Already completed."}}
			}
			prior := len(j.Events)
			phone := &simulatedSession{state: map[string]string{"read": "ok"}}
			var opened []*helperNoteSession
			driver := buildDriverFixture{open: func(_ bool) (Session, error) {
				err := tc.setupErr
				if tc.retry && len(opened) == 0 {
					err = ErrSessionLost
				}
				session := &helperNoteSession{checkpointSetupSession: checkpointSetupSession{phone, err}, note: tc.note}
				opened = append(opened, session)
				return session, nil
			}}
			device := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, ConnectionID: j.Assignment.ConnectionID, Platform: protocol.Android, Connection: "connected"}
			s := Service{Cloud: &apkCloud{}, Store: recoveryStore(t), Drivers: map[string]Driver{protocol.Android: driver}, AppIDs: map[string]string{protocol.Android: fixtureApp}}
			saved, err := s.runAssignment(context.Background(), j, device, protocol.LeaseTiming{ServerTime: 1000, LeaseExpiresAt: 31000}, tc.retry)
			if err != nil || saved.Result == nil || saved.Result.Verdict != tc.verdict || len(phone.taps) != 0 {
				t.Fatal(saved.Result, err, phone.taps)
			}
			var kinds []string
			for _, ev := range saved.Events[prior:] {
				kinds = append(kinds, ev.Kind)
				if ev.Kind == "recovery" && (ev.StepID != "read" || ev.Message != receipt) {
					t.Fatal("incorrect recovery evidence", ev)
				}
			}
			if !reflect.DeepEqual(kinds, tc.events) {
				t.Fatal(kinds)
			}
			for _, session := range opened {
				want := 1
				if session.setupError != nil {
					want = 0
				}
				if session.taken != want {
					t.Fatalf("consumed receipt %d times after %v", session.taken, session.setupError)
				}
			}
		})
	}
}
