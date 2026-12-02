package runner

import (
	"context"
	"slices"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func externallyObservableCase() Journal {
	human := step("verify", "handoff")
	human.Target.Value = "verified_user"
	human.WaitMs = 60_000
	avatar := step("avatar", "tap")
	avatar.Target.Value = "save_avatar"
	name := step("name", "tap")
	name.Target.Value = "save_name"
	for _, s := range []*protocol.Step{&avatar, &name} {
		s.After = &protocol.Locator{Using: "id", Value: s.ID + "_saved"}
		s.ExternalCompletion = &protocol.ExternalCompletion{Mode: "state-only", Surface: protocol.Locator{Using: "id", Value: "screen_profile"}}
	}
	return journal(human, avatar, name)
}

type externalTestPhone struct {
	explicitHandoffPhone
	alias bool
}

func (s *externalTestPhone) Find(ctx context.Context, l protocol.Locator) ([]Element, error) {
	items, err := s.explicitHandoffPhone.Find(ctx, l)
	if s.alias && len(items) == 1 && (l.Value == "avatar_saved" || l.Value == "name_saved") {
		items[0].Ref = "terminal-page"
	}
	return items, err
}

func TestExternalCompletionRequiresIndependentCurrentRunEvidence(t *testing.T) {
	for _, tc := range []struct {
		name     string
		want     string
		external []string
	}{
		{"two human-completed states", "passed", []string{"avatar", "name"}},
		{"already present at baseline", "needs-review", nil},
		{"wrong page at baseline", "needs-review", nil},
		{"same final page aliases both controls", "needs-review", nil},
		{"new information between receipts", "needs-review", []string{"avatar"}},
		{"only final state present", "needs-review", nil},
		{"cannot replay an unverified non-repeatable tap", "needs-review", nil},
		{"lock while waiting obscures baseline", "needs-review", nil},
		{"duplicate signed proof selectors", "needs-review", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			j := externallyObservableCase()
			p := &externalTestPhone{}
			p.foreground = fixtureApp
			p.state = map[string]string{"screen_profile": "", "save_avatar": "", "save_name": ""}
			switch tc.name {
			case "already present at baseline":
				p.state["avatar_saved"] = ""
			case "wrong page at baseline":
				delete(p.state, "screen_profile")
			case "same final page aliases both controls":
				p.alias = true
			case "lock while waiting obscures baseline":
				p.locked = true
			case "duplicate signed proof selectors":
				j.Assignment.Job.Steps[2].After.Value = "avatar_saved"
			}
			var receipts []string
			e := Executor{Store: recoveryStore(t), Handoff: func(ctx context.Context, id, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					p.state["verified_user"] = ""
					p.state["screen_profile"] = ""
					p.locked = false
					if tc.name != "cannot replay an unverified non-repeatable tap" && tc.name != "only final state present" {
						p.state["avatar_saved"] = ""
					}
					p.state["name_saved"] = ""
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}, Publish: func(events []protocol.Event) {
				last := events[len(events)-1]
				if last.CompletionSource == "observed-state" {
					receipts = append(receipts, last.StepID)
					if tc.name == "new information between receipts" && last.StepID == "avatar" {
						delete(p.state, "name_saved")
					}
				}
			}}
			result, err := e.Execute(context.Background(), p, &j)
			if err != nil || result == nil || result.Verdict != tc.want || !slices.Equal(receipts, tc.external) || len(p.taps) > 0 {
				t.Fatalf("result=%+v err=%v receipts=%v taps=%v", result, err, receipts, p.taps)
			}
		})
	}
}

func TestExternalCompletionReopenAndCaseReuse(t *testing.T) {
	j := externallyObservableCase()
	p := &externalTestPhone{}
	p.foreground = fixtureApp
	p.state = map[string]string{"screen_profile": ""}
	store := recoveryStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	e := Executor{Store: store, Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		cancel()
		return h, now, nil
	}}
	result, err := e.Execute(ctx, p, &j)
	if err != nil || result != nil || j.ExternalBaseline == nil || len(j.ExternalBaseline.Missing) != 2 {
		t.Fatal(result, err, j.ExternalBaseline)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatal(saved, err)
	}
	j = saved[0]
	p.state["verified_user"] = ""
	p.state["avatar_saved"] = ""
	p.state["name_saved"] = ""
	e.Handoff = func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		return h, now, nil
	}
	result, err = e.Execute(context.Background(), p, &j)
	if err != nil || result == nil || result.Verdict != "passed" || len(p.taps) > 0 {
		t.Fatal(result, err, p.taps)
	}
	// Reusing the same signed case/regression on the same phone starts a new run.
	j = externallyObservableCase()
	j.Assignment.Job.RunID = "regression-2"
	result, err = e.Execute(context.Background(), p, &j)
	if err != nil || result == nil || result.Verdict != "needs-review" || j.Checkpoint != 1 || len(p.taps) > 0 {
		t.Fatal(result, err, j.Checkpoint, p.taps)
	}
}

func TestExternalUntouchedRepeatSafeActionStillRunsNormally(t *testing.T) {
	j := externallyObservableCase()
	j.Assignment.Job.Steps = j.Assignment.Job.Steps[:2]
	j.Assignment.Job.Steps[1].RepeatSafe = true
	p := &externalTestPhone{}
	p.foreground = fixtureApp
	p.state = map[string]string{"screen_profile": "", "save_avatar": ""}
	p.tap = func(_ context.Context, ref string) error { p.state["avatar_saved"] = ""; return nil }
	e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		p.state["verified_user"] = ""
		h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
		return h, now, nil
	}}
	result, err := e.Execute(context.Background(), p, &j)
	if err != nil || result == nil || result.Verdict != "passed" || !slices.Equal(p.taps, []string{"save_avatar"}) || j.Events[len(j.Events)-1].CompletionSource != "" {
		t.Fatal(result, err, p.taps)
	}
}

func TestExternalCompletionCannotReceiptWrongTextOrVanishingMarker(t *testing.T) {
	for _, change := range []string{"wrong text", "vanishes during second read"} {
		t.Run(change, func(t *testing.T) {
			j := externallyObservableCase()
			j.Assignment.Job.Steps = j.Assignment.Job.Steps[:2]
			expected := "新结果"
			check := step("check", "assertText")
			check.Target = *j.Assignment.Job.Steps[1].After
			check.Target.Value = fixtureApp + ":id/" + check.Target.Value
			check.ExpectedText = &expected
			j.Assignment.Job.Steps = append(j.Assignment.Job.Steps, check)
			p := &externalTestPhone{}
			p.foreground = fixtureApp
			p.state = map[string]string{"screen_profile": ""}
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					p.state["verified_user"] = ""
					p.state["avatar_saved"] = "旧结果"
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}, Publish: func(events []protocol.Event) {
				ev := events[len(events)-1]
				if change == "vanishes during second read" && ev.Kind == "step" && ev.StepID == "verify" {
					p.state["avatar_saved"] = expected
					// The first check reads surface, marker, surface. The next
					// sample must observe the changed marker on the same page.
					p.afterFind = func() { p.afterFind = func() { delete(p.state, "avatar_saved") } }
				}
			}}
			result, err := e.Execute(context.Background(), p, &j)
			if err != nil || result == nil || result.Verdict != "needs-review" || j.Checkpoint != 1 || len(p.taps) > 0 {
				t.Fatal(result, err, j.Checkpoint, p.taps)
			}
		})
	}
}
