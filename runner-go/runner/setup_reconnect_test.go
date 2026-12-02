package runner

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type checkpointSetupSession struct {
	*simulatedSession
	setupError error
}

func (s *checkpointSetupSession) PrepareCase(context.Context, protocol.Job, bool) error {
	return s.setupError
}

func TestResumedSetupRetriesOnlyRecoverableReadAndReportsItsStep(t *testing.T) {
	foreign := errors.New("UiAutomator2 is in use by a different session")
	for _, tc := range []struct {
		name        string
		action      string
		resume      bool
		setupErrors []error
		verdict     string
		events      []string
	}{
		{"owned helper recovered", "assertVisible", true, []error{ErrSessionLost, nil}, "passed", []string{"warning", "recovery", "step"}},
		{"owned helper remains unavailable", "assertVisible", true, []error{ErrSessionLost, ErrSessionLost}, "blocked", []string{"warning", "warning"}},
		{"foreign helper stays untouched", "assertVisible", true, []error{foreign}, "blocked", []string{"warning"}},
		{"resume must not retry a write", "tap", true, []error{ErrSessionLost}, "blocked", []string{"warning"}},
		{"fresh run", "assertVisible", false, []error{ErrSessionLost}, "blocked", []string{"warning"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			j := journal(step("earlier-tap", "tap"), step("original-step", tc.action))
			j.Assignment.Job.Steps[0].After = &j.Assignment.Job.Steps[1].Target
			j.Checkpoint = 1
			j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: "earlier-tap", Message: "Tap already verified"}}
			device := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, ConnectionID: j.Assignment.ConnectionID, Platform: protocol.Android, Connection: "connected"}
			phone := &simulatedSession{state: map[string]string{"original-step": "Ready"}}
			opened := 0
			driver := buildDriverFixture{open: func(launch bool) (Session, error) {
				if opened >= len(tc.setupErrors) || (launch && (tc.resume || opened > 0)) {
					t.Fatalf("unexpected launch=%t, attempt=%d", launch, opened)
				}
				err := tc.setupErrors[opened]
				opened++
				return &checkpointSetupSession{phone, err}, nil
			}}
			s := Service{Cloud: &apkCloud{}, Store: recoveryStore(t), Drivers: map[string]Driver{protocol.Android: driver}, AppIDs: map[string]string{protocol.Android: fixtureApp}}
			saved, err := s.runAssignment(context.Background(), j, device, protocol.LeaseTiming{ServerTime: 1000, LeaseExpiresAt: 31000}, tc.resume)
			if err != nil || saved.Result == nil || saved.Result.Verdict != tc.verdict || opened != len(tc.setupErrors) || len(phone.taps) != 0 {
				t.Fatal(saved.Result, err, opened, phone.taps)
			}
			var kinds []string
			for _, ev := range saved.Events[1:] {
				if ev.StepID != "original-step" {
					t.Fatal("incorrect event step", ev)
				}
				kinds = append(kinds, ev.Kind)
			}
			if !reflect.DeepEqual(kinds, tc.events) {
				t.Fatal(kinds)
			}
			if saved.Result.Verdict == "blocked" && (saved.Result.StepID != "original-step" || saved.Checkpoint != 1) {
				t.Fatal("wrong blocked checkpoint", saved)
			}
		})
	}
}
