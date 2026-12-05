package runner

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const fixtureApp = "com.example.app"

func journal(steps ...protocol.Step) Journal {
	hash := strings.Repeat("a", 64)
	return Journal{Assignment: protocol.Assignment{
		Job:      protocol.Job{RunID: "run-1", CaseID: "login", Platform: protocol.Android, AppID: fixtureApp, Steps: steps},
		DeviceID: hash, HardwareHash: hash, ConnectionID: "wireless-1",
		LeaseToken: "392da001-1d1b-4bae-a731-afccd3137132",
	}}
}

func step(id, action string) protocol.Step {
	return protocol.Step{ID: id, Action: action, TimeoutMs: 500, Target: protocol.Locator{Using: "id", Value: id}}
}

type simulatedSession struct {
	finds []string
	taps  []string
	state map[string]string
	tap   func(context.Context, string) error
}

func (s *simulatedSession) Foreground(context.Context) (string, error) { return fixtureApp, nil }
func (s *simulatedSession) Find(_ context.Context, target protocol.Locator) ([]Element, error) {
	s.finds = append(s.finds, target.Value)
	if content, ok := s.state[target.Value]; ok {
		return []Element{{Ref: target.Value, Text: content, Visible: true}}, nil
	}
	return nil, nil
}
func (s *simulatedSession) Tap(ctx context.Context, ref string) error {
	s.taps = append(s.taps, ref)
	if s.tap != nil {
		return s.tap(ctx, ref)
	}
	return nil
}
func (s *simulatedSession) Screenshot(context.Context) ([]byte, error) { return nil, nil }
func (s *simulatedSession) Close(context.Context) error                { return nil }

func TestCheckpointSurvivesClosingAndResumesAtNextStep(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	run := journal(step("done", "assertVisible"), step("remaining", "assertVisible"))
	run.Checkpoint = 1
	run.Events = []protocol.Event{{Sequence: 1, StepID: "done", Kind: "step", Message: "Step completed."}}
	if err := store.Save(&run); err != nil {
		t.Fatal(err)
	}
	restored, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	phone := &simulatedSession{state: map[string]string{"remaining": "Ready"}}
	result, err := (Executor{Store: store}).Execute(context.Background(), phone, &restored[0])
	if err != nil || result == nil || result.Verdict != "passed" {
		t.Fatalf("restore result = %+v, %v", result, err)
	}
	if !reflect.DeepEqual(phone.finds, []string{"remaining"}) || restored[0].Events[1].Sequence != 2 {
		t.Fatalf("replayed checkpoint: %+v", phone.finds)
	}
}

func TestTapIntentIsDurableAndAmbiguousOutcomeIsNeverReplayed(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	run := journal(step("submit", "tap"))
	phone := &simulatedSession{state: map[string]string{"submit": "Submit"}, tap: func(context.Context, string) error {
		current, err := store.Load()
		if err != nil || len(current) != 1 || current[0].PendingStep != "submit" {
			t.Fatalf("tap occurred before its intent was durable: %v", err)
		}
		return errors.New("connection lost after tap")
	}}
	execute := Executor{Store: store}
	for range 2 {
		result, err := execute.Execute(context.Background(), phone, &run)
		if err != nil || result == nil || result.Verdict != "needs-review" {
			t.Fatalf("ambiguous result = %+v, %v", result, err)
		}
	}
	if len(phone.taps) != 1 {
		t.Fatalf("tap count = %d", len(phone.taps))
	}
}

func TestPhoneObservationWinsOverRemoteBlockedReply(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	handoff := step("account", "handoff")
	expected := "QA account"
	handoff.ExpectedText, handoff.Prompt, handoff.WaitMs = &expected, "Complete on the phone", 5_000
	run := journal(handoff, step("home", "assertVisible"))
	phone := &simulatedSession{state: map[string]string{"home": "", "account": "Other account"}}
	var modes []string
	execute := Executor{Store: store, Handoff: func(_ context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
		modes = append(modes, mode)
		now := time.Now().UnixMilli()
		out := protocol.Handoff{RequestID: "6fa3159b-7624-4727-bdab-20cbf1900474", RunID: "run-1", CaseID: "login",
			DeviceID: run.Assignment.DeviceID, StepID: stepID, State: "completed", ExpiresAt: now + 5_000}
		if mode == "open" {
			saved, err := store.Load()
			if err != nil || saved[0].HandoffUntil <= now {
				t.Fatalf("handoff opened before checkpoint was issued: %+v, %v", saved, err)
			}
			phone.state["account"] = "QA account"
			out.State, out.Reply = "waiting", &protocol.HandoffReply{Decision: "blocked", Source: "admin"}
		}
		return out, now, nil
	}}
	result, err := execute.Execute(context.Background(), phone, &run)
	if err != nil || result == nil || result.Verdict != "passed" {
		t.Fatalf("handoff result = %+v, %v", result, err)
	}
	if !reflect.DeepEqual(modes, []string{"open", "observe"}) || len(phone.taps) != 0 || run.Checkpoint != 2 || run.HandoffID != "" {
		t.Fatalf("unexpected handoff: modes=%v taps=%v checkpoint=%d", modes, phone.taps, run.Checkpoint)
	}
}

func TestLongCaseContinuesFromSavedCheckpoint(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const resumeAfter = 450
	steps := make([]protocol.Step, protocol.MaxCaseSteps)
	phone := &simulatedSession{state: make(map[string]string)}
	run := journal(steps...)
	for i := range steps {
		id := fmt.Sprintf("step-%d", i+1)
		steps[i] = step(id, "assertVisible")
		phone.state[id] = "Visible"
		if i < resumeAfter {
			run.Events = append(run.Events, protocol.Event{Sequence: i + 1, StepID: id, Kind: "step", Message: "Step completed."})
		}
	}
	run.Checkpoint = resumeAfter
	if err := store.Save(&run); err != nil {
		t.Fatal(err)
	}
	restored, err := store.Load()
	if err != nil || len(restored) != 1 {
		t.Fatalf("load checkpoint: %d runs, %v", len(restored), err)
	}
	result, err := (Executor{Store: store}).Execute(context.Background(), phone, &restored[0])
	if err != nil || result == nil || result.Verdict != "passed" || restored[0].Checkpoint != protocol.MaxCaseSteps {
		t.Fatalf("result: %+v, checkpoint: %d, error: %v", result, restored[0].Checkpoint, err)
	}
	if len(phone.finds) != len(steps)-resumeAfter || phone.finds[0] != "step-451" || phone.finds[len(phone.finds)-1] != "step-500" {
		t.Fatalf("unexpected resumed steps: %v", phone.finds)
	}
}

type mergedTitleSession struct {
	*simulatedSession
	titles []string
}

func (s *mergedTitleSession) ReadTapTarget(ctx context.Context, target protocol.Locator) ([]Element, error) {
	s.titles = append(s.titles, target.Value)
	return []Element{{Ref: "native-row", Visible: true}}, nil
}

func TestMergedTitleOnlyResolvesClickAndStillNeedsOriginalAfter(t *testing.T) {
	for _, arrive := range []bool{true, false} {
		store, err := NewJournalStore(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		open := step("open", "tap")
		destination := step("destination", "assertVisible")
		open.After = &destination.Target
		open.TimeoutMs = 50
		device := &mergedTitleSession{simulatedSession: &simulatedSession{state: map[string]string{}}}
		device.tap = func(context.Context, string) error {
			if arrive {
				device.state[destination.Target.Value] = "arrived"
			}
			return nil
		}
		run := journal(open, destination)
		result, err := (Executor{Store: store}).Execute(context.Background(), device, &run)
		if err != nil || result == nil {
			t.Fatalf("execution: %+v, %v", result, err)
		}
		if len(device.taps) != 1 || len(device.titles) != 1 || device.titles[0] != open.Target.Value || device.taps[0] != "native-row" {
			t.Fatalf("taps %v, title lookups %v", device.taps, device.titles)
		}
		if (result.Verdict == "passed") != arrive {
			t.Fatalf("arrival %v, verdict %s", arrive, result.Verdict)
		}
	}
}
