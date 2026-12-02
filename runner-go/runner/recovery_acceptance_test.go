package runner

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// Replay two actions the tester completed while the original handoff was open.
// The tester sends no platform reply. Only the later device markers close the steps.
func TestReplayPersonAhead(t *testing.T) {
	testCase := externallyObservableCase()
	testCase.Assignment.Job.Steps = append(testCase.Assignment.Job.Steps, step("next", "assertVisible"))
	phone := &externalTestPhone{}
	phone.foreground = fixtureApp
	phone.state = map[string]string{"screen_profile": "", "save_avatar": "", "save_name": "", "next": ""}
	var opened, observed time.Time
	var accepted []string
	visionCalls := 0
	exec := Executor{
		Store: recoveryStore(t),
		Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
			if id != "verify" {
				t.Fatalf("unexpected handoff %q", id)
			}
			switch mode {
			case "open":
				if opened.IsZero() {
					opened = time.Now()
					phone.state["verified_user"] = ""
					phone.state["avatar_saved"] = ""
					phone.state["name_saved"] = ""
				}
			case "observe":
				observed = time.Now()
			default:
				t.Fatalf("unexpected handoff operation %s", mode)
			}
			receipt, serverTime := challengeReceipt(&testCase, mode)
			return receipt, serverTime, nil
		},
		Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			visionCalls++
			return protocol.VisionAssessment{}, errors.New("unexpected visual decision")
		},
		Publish: func(events []protocol.Event) {
			event := events[len(events)-1]
			if event.CompletionSource == "observed-state" {
				accepted = append(accepted, event.StepID)
			}
		},
	}
	start := time.Now()
	result, err := exec.Execute(t.Context(), phone, &testCase)
	wall := time.Since(start)
	if err != nil || result == nil || result.Verdict != "passed" || testCase.Checkpoint != 4 ||
		!slices.Equal(accepted, []string{"avatar", "name"}) || !slices.Contains(phone.finds, "next") ||
		len(phone.taps) != 0 || visionCalls != 0 || opened.IsZero() || !observed.After(opened) {
		t.Fatalf("result=%+v err=%v checkpoint=%d accepted=%v taps=%v visions=%d wait=%v..%v", result, err, testCase.Checkpoint, accepted, phone.taps, visionCalls, opened, observed)
	}
	wait := observed.Sub(opened)
	t.Logf("replay=person-ahead verdict=%s checkpoint=%d/4 external_receipts=%v runner_taps=%d visual_requests=%d total=%s human_wait=%s execution=%s",
		result.Verdict, testCase.Checkpoint, accepted, len(phone.taps), visionCalls, wall.Round(time.Microsecond), wait.Round(time.Microsecond), (wall - wait).Round(time.Microsecond))
}

// The click is delivered; its transport response is lost. Start a fresh executor
// from the disk journal, both with and without the signed postcondition visible.
func TestReplayClickThenDisconnect(t *testing.T) {
	for _, tc := range []struct {
		name, verdict string
		hasProof      bool
		checkpoint    int
		purpose       string
	}{
		{"receipt-present", "passed", true, 2, ""},
		{"receipt-missing", "needs-review", false, 0, ""},
		{"page-observed", "passed", true, 2, "navigation"},
		{"page-unreadable", "blocked", false, 0, "navigation"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			action := "submit"
			if tc.purpose == "navigation" {
				action = "open-page"
			}
			submit := step(action, "tap")
			submit.Purpose = tc.purpose
			submit.After = &protocol.Locator{Using: "id", Value: "new_receipt"}
			testCase := journal(submit, step("next", "assertVisible"))
			store := recoveryStore(t)
			phone := &recoverySession{foreground: fixtureApp, simulatedSession: simulatedSession{state: map[string]string{action: action, "next": ""}}}
			phone.tap = func(context.Context, string) error {
				if tc.hasProof {
					phone.state["new_receipt"] = "Saved"
				}
				return ErrDeviceDisconnected
			}
			visionCalls := 0
			vision := func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
				visionCalls++
				return protocol.VisionAssessment{}, errors.New("unexpected visual decision")
			}
			start := time.Now()
			result, err := (Executor{Store: store, Vision: vision}).Execute(t.Context(), phone, &testCase)
			if result != nil || !errors.Is(err, ErrDeviceDisconnected) {
				t.Fatalf("disconnect: %v %v", result, err)
			}
			saved, err := store.Load()
			if err != nil || len(saved) != 1 || saved[0].Checkpoint != 0 || saved[0].PendingStep != action || !saved[0].PendingTapProof {
				t.Fatalf("saved: %+v %v", saved, err)
			}
			result, err = (Executor{Store: store, Vision: vision}).Execute(t.Context(), phone, &saved[0])
			wall := time.Since(start)
			if err != nil || result == nil || result.Verdict != tc.verdict || saved[0].Checkpoint != tc.checkpoint ||
				!slices.Equal(phone.taps, []string{action}) || slices.Contains(phone.finds, "next") != tc.hasProof || visionCalls != 0 {
				t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v found=%v visions=%d", result, err, saved[0].Checkpoint, phone.taps, phone.finds, visionCalls)
			}
			t.Logf("replay=click-disconnect/%s verdict=%s checkpoint=%d/2 runner_taps=%d visual_requests=%d total=%s human_wait=0s execution=%s",
				tc.name, result.Verdict, saved[0].Checkpoint, len(phone.taps), visionCalls, wall.Round(time.Microsecond), wall.Round(time.Microsecond))
		})
	}
}
