package runner

import (
	"context"
	"slices"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestRestartReusesAnalyzedSceneOnlyForOriginalStep(t *testing.T) {
	phone, run := newNavigationTest(t, protocol.Android, "录音列表")
	second := step("summary", "assertVisible")
	second.TimeoutMs = 10
	run.Assignment.Job.Steps = append(run.Assignment.Job.Steps, second)

	dir := t.TempDir()
	store, err := NewJournalStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	var requests []string
	initial := Executor{
		Store: store,
		Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
			requests = append(requests, r.StepID)
			return protocol.VisionAssessment{Decision: "wait"}, nil
		},
		Publish: func(_ []protocol.Event) {
			if run.VisualRecovery.LastAction == "wait" {
				stop() // The journal now contains the acknowledged decision for step one.
			}
		},
	}
	result, err := initial.Execute(ctx, phone, &run)
	if err != nil || result != nil || !slices.Equal(requests, []string{"record-list"}) {
		t.Fatal(result, err, requests)
	}

	reopened, err := NewJournalStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := reopened.Load()
	if err != nil || len(saved) != 1 || saved[0].Checkpoint != 0 ||
		saved[0].VisualRecovery.AwaitingDecision || saved[0].VisualRecovery.Round != 1 {
		t.Fatal(saved, err)
	}
	// The first read still misses the target. It becomes accessible during
	// the next capture. Both steps have exactly the same visible screen.
	frame := fixturePNG(t)
	phone.screenshot = func() ([]byte, error) {
		phone.state["record-list"] = "我的录音"
		return frame, nil
	}
	restarted := Executor{Store: reopened, Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		requests = append(requests, r.StepID)
		if r.StepID != second.ID || r.Round != 1 || r.Resume {
			t.Fatalf("unexpected model request after restart: step=%s round=%d resume=%v", r.StepID, r.Round, r.Resume)
		}
		phone.state[second.ID] = "Ready"
		return protocol.VisionAssessment{Decision: "wait"}, nil
	}}
	result, err = restarted.Execute(t.Context(), phone, &saved[0])
	if err != nil || result == nil || result.Verdict != "passed" || saved[0].Checkpoint != 2 ||
		!slices.Equal(requests, []string{"record-list", second.ID}) || len(phone.taps) != 0 {
		t.Fatal(result, err, saved[0].Checkpoint, requests, phone.taps)
	}
}

func TestNewEvidenceCanReopenUnchangedSceneWithinRoundLimit(t *testing.T) {
	for _, tc := range []struct {
		name       string
		ready      bool
		verdict    string
		checkpoint int
	}{
		{"fresh-decision", true, "passed", 1},
		{"superseded-every-round", false, "failed", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, run := newNavigationTest(t, protocol.Android, "录音列表")
			run.Assignment.Job.Recovery.MaxAttempts = 2
			var rounds []int
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				rounds = append(rounds, r.Round)
				if tc.ready && r.Round == 2 {
					// The next local read must still verify the original assertion.
					phone.state["record-list"] = "我的录音"
					return protocol.VisionAssessment{Decision: "wait"}, nil
				}
				return protocol.VisionAssessment{Decision: "wait", RecheckIfUnchanged: true}, nil
			}}
			result, err := e.Execute(t.Context(), phone, &run)
			if err != nil || result == nil || result.Verdict != tc.verdict || run.Checkpoint != tc.checkpoint ||
				!slices.Equal(rounds, []int{1, 2}) || len(phone.taps) != 0 {
				t.Fatalf("result=%v err=%v checkpoint=%d model rounds=%v taps=%v", result, err, run.Checkpoint, rounds, phone.taps)
			}
		})
	}
}
