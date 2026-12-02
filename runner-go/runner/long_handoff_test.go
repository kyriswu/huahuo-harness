package runner

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

func TestHumanWaitPolicyKeepsStepDeadline(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		action                   string
		caseWait, stepWait, want time.Duration
	}{
		{"old implicit permission", "tap", 0, 0, 30 * time.Minute},
		{"old explicit step", "handoff", 0, 15 * time.Minute, 15 * time.Minute},
		{"explicit step overrides case", "handoff", 2 * time.Hour, 15 * time.Minute, 15 * time.Minute},
		{"step inherits case", "handoff", 2 * time.Hour, 0, 2 * time.Hour},
		{"long explicit step", "handoff", 0, 2 * time.Hour, 2 * time.Hour},
		{"case limit exceeded", "tap", 2*time.Hour + time.Millisecond, 0, 0},
		{"step limit exceeded", "handoff", 0, 2*time.Hour + time.Millisecond, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				item := step("decision", tc.action)
				item.WaitMs = tc.stepWait.Milliseconds()
				j := journal(item)
				j.Assignment.Job.HumanWaitMs = tc.caseWait.Milliseconds()
				start := time.Now()
				err := j.startHandoffDeadline(item)
				if tc.want == 0 {
					if err == nil || j.HandoffUntil != 0 {
						t.Fatalf("invalid wait produced deadline %d, err %v", j.HandoffUntil, err)
					}
					return
				}
				until := start.Add(tc.want).UnixMilli()
				if err != nil || j.HandoffUntil != until {
					t.Fatalf("deadline %d, want %d, err %v", j.HandoffUntil, until, err)
				}
				time.Sleep(tc.want)
				if err := j.startHandoffDeadline(item); err != nil || j.HandoffUntil != until {
					t.Fatalf("extended original deadline to %d, err %v", j.HandoffUntil, err)
				}
			})
		})
	}
}

func TestLongPermissionHandoffReturnsFromSettingsAtMinute65(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		submit := step("submit", "tap")
		submit.Permission = &protocol.CasePermission{Kind: "camera", Choice: "allow"}
		submit.After = &protocol.Locator{Using: "id", Value: "receipt"}
		j := journal(submit, step("next", "assertVisible"))
		j.Assignment.Job.HumanWaitMs = (2 * time.Hour).Milliseconds()
		j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1, Reactivate: true}
		p := &surfacePhone{}
		p.foreground = fixtureApp
		p.state = map[string]string{"submit": "提交", "next": "下一步"}
		p.tap = func(context.Context, string) error {
			p.state["receipt"] = "camera_denied"
			return nil
		}

		var opened time.Time
		var observedAt int64
		interrupted := false
		e := Executor{Store: recoveryStore(t)}
		e.Handoff = func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
			h, now := challengeReceipt(&j, mode)
			if opened.IsZero() {
				opened = time.Now()
				p.foreground = "com.android.settings"
			}
			if j.HandoffChallenge != "permission" || id != submit.ID || j.Checkpoint != 0 || j.PendingStep != submit.ID ||
				j.HandoffUntil != opened.Add(2*time.Hour).UnixMilli() || j.HandoffID != "" && j.HandoffID != h.RequestID {
				t.Fatal("lost original step, request or deadline", id, j.Checkpoint, j.HandoffID, j.HandoffUntil)
			}
			elapsed := time.Since(opened)
			if mode == "open" && elapsed >= 31*time.Minute && !interrupted {
				interrupted = true
				return protocol.Handoff{}, 0, &cloud.StatusError{Status: 409}
			}
			if mode == "open" && elapsed >= 65*time.Minute {
				p.state["receipt"], p.foreground = "camera_granted", fixtureApp
			}
			if mode == "observe" {
				if j.HandoffProof == nil || j.HandoffProof.RequestID != h.RequestID {
					t.Fatal("missing bound observation")
				}
				observedAt = j.HandoffProof.ObservedAt
			}
			return h, now, nil
		}
		r, err := e.Execute(t.Context(), p, &j)
		if r != nil || !errors.Is(err, ErrDeviceDisconnected) || !interrupted {
			t.Fatalf("interruption at minute 31: result=%+v err=%v", r, err)
		}
		stored, err := e.Store.Load()
		if err != nil || len(stored) != 1 || stored[0].HandoffID != j.HandoffID || stored[0].HandoffUntil != j.HandoffUntil ||
			stored[0].Assignment.Job.HumanWaitMs != j.Assignment.Job.HumanWaitMs {
			t.Fatal("missing original request, deadline or policy after restart", err)
		}
		j = stored[0]
		if err := (Service{Store: e.Store}).checkpointRestored(&j, true); err != nil {
			t.Fatal(err)
		}
		r, err = e.Execute(t.Context(), p, &j)
		if err != nil || r == nil || r.Verdict != "passed" || j.Checkpoint != 2 || !slices.Equal(p.taps, []string{"submit"}) || p.reopened {
			t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v reactivated=%t", r, err, j.Checkpoint, p.taps, p.reopened)
		}
		if wait := time.Duration(observedAt-opened.UnixMilli()) * time.Millisecond; wait < 65*time.Minute || wait > 65*time.Minute+2*time.Second {
			t.Fatalf("observation at %v after opening", wait)
		}
		var changes []string
		for _, event := range j.Events {
			if event.Message == handoffLeftApp || event.Message == handoffReturned || event.Kind == "step" {
				changes = append(changes, event.Message)
			}
		}
		if len(changes) != 4 || changes[0] != handoffLeftApp || changes[1] != handoffReturned {
			t.Fatal("missing report transitions or step receipts", changes)
		}
	})
}
