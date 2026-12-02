package runner

import (
	"context"
	"slices"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type explicitHandoffPhone struct {
	recoverySession
	locked    bool
	afterFind func()
}

func (p *explicitHandoffPhone) IsLocked(context.Context) (bool, error) { return p.locked, nil }
func (p *explicitHandoffPhone) Find(ctx context.Context, loc protocol.Locator) ([]Element, error) {
	items, err := p.simulatedSession.Find(ctx, loc)
	if p.afterFind != nil {
		run := p.afterFind
		p.afterFind = nil
		run()
	}
	return items, err
}

func TestExplicitHandoffShowsOwnedOverlayAndReturnsToOriginalProof(t *testing.T) {
	step := step("profile", "handoff")
	step.WaitMs = 60_000
	j := journal(step)
	p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
	p.state = map[string]string{}
	p.alert = &Alert{Kind: "permission", Text: "private dialog contents", ContainsTarget: func(context.Context, protocol.Locator, *string) (bool, error) { return false, nil }}
	e := Executor{Store: recoveryStore(t)}
	report := e.explicitHandoffReporter(&j, step.ID)
	read := func(want bool) {
		got, err := explicitHandoffObserved(t.Context(), p, &j, step, report)
		if err != nil || got != want {
			t.Fatalf("observed=%v err=%v", got, err)
		}
	}
	read(false) // Before the cloud opens the request.
	h, _ := challengeReceipt(&j, "open")
	j.HandoffID, j.HandoffUntil = h.RequestID, 42_000
	read(false)
	report = e.explicitHandoffReporter(&j, step.ID) // A restart reloads the last reported transition.
	read(false)
	p.alert.Text = "请进行指纹验证（private account）"
	read(false)
	read(false)
	p.alert = nil
	read(false) // The overlay has gone, but the profile is not saved.
	read(false)
	if got := explicitHandoffOverlay(j.Events, step.ID); got != "" {
		t.Fatalf("stale overlay %q", got)
	}
	p.state["profile"] = "资料已保存"
	read(true)
	var messages []string
	for _, event := range j.Events {
		messages = append(messages, event.Message)
	}
	if !slices.Equal(messages, []string{overlayPermission, overlayBiometric, overlayCleared}) ||
		j.Checkpoint != 0 || j.HandoffID != h.RequestID || j.HandoffUntil != 42_000 || len(p.taps) != 0 || p.clicks != 0 {
		t.Fatalf("events=%v checkpoint=%d request=%s deadline=%d taps=%v", messages, j.Checkpoint, j.HandoffID, j.HandoffUntil, p.taps)
	}
}

func TestExplicitHandoffKeepsRequestWhenTargetIsCovered(t *testing.T) {
	for _, scenario := range []string{"locked", "biometric", "permission", "lock during read", "dialog during read", "same text behind dialog"} {
		t.Run(scenario, func(t *testing.T) {
			human := step("manual", "handoff")
			human.WaitMs = 60000
			j := journal(human)
			p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
			p.state = map[string]string{"manual": "首页"}
			block := func() {
				switch scenario {
				case "locked", "lock during read":
					p.locked = true
				case "permission", "dialog during read":
					p.alert = &Alert{Kind: "permission", Text: "允许访问相机？"}
				case "same text behind dialog":
					p.alert = &Alert{Text: "首页"}
				default:
					p.alert = &Alert{Kind: "biometric", Text: "请完成指纹验证"}
				}
			}
			if scenario == "lock during read" || scenario == "dialog during read" {
				p.afterFind = block
			} else {
				block()
			}
			var modes []string
			e := Executor{Store: recoveryStore(t), Handoff: func(ctx context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
				modes = append(modes, mode)
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					if j.HandoffChallenge != "" || j.Checkpoint != 0 {
						t.Fatal("replaced the explicit checkpoint")
					}
					p.locked, p.alert = false, nil
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}}
			result, err := e.Execute(context.Background(), p, &j)
			if err != nil || result == nil || result.Verdict != "passed" || !slices.Equal(modes, []string{"open", "observe"}) || len(p.taps) != 0 || p.clicks != 0 {
				t.Fatalf("modes=%v result=%+v err=%v", modes, result, err)
			}
		})
	}
}

func TestExplicitHandoffAcceptsOnlySignedVisibleDialogEvidence(t *testing.T) {
	for _, tc := range []struct {
		name          string
		replace, lock bool
	}{
		{name: "expected permission prompt"},
		{name: "prompt replaced during scoped read", replace: true},
		{name: "screen locks during scoped read", lock: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			human := step("manual", "handoff")
			human.WaitMs = 60000
			want := "允许访问麦克风？"
			human.ExpectedText = &want
			j := journal(human)
			p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
			p.state = map[string]string{}
			p.alert = &Alert{Text: want}
			reads := 0
			p.alert.ContainsTarget = func(_ context.Context, target protocol.Locator, expected *string) (bool, error) {
				reads++
				if target != human.Target || expected == nil || *expected != want {
					t.Fatal("changed signed target")
				}
				if reads == 1 && tc.replace {
					p.alert = &Alert{Text: "下一项权限"}
				}
				if reads == 1 && tc.lock {
					p.locked = true
				}
				return true, nil
			}
			original := p.alert
			var modes []string
			e := Executor{Store: recoveryStore(t), Handoff: func(ctx context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
				modes = append(modes, mode)
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					p.alert, p.locked = original, false
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}}
			result, err := e.Execute(context.Background(), p, &j)
			wanted := []string{"observe"}
			if tc.lock || tc.replace {
				wanted = []string{"open", "observe"}
			}
			if err != nil || result == nil || result.Verdict != "passed" || !slices.Equal(modes, wanted) || len(p.taps) != 0 || p.clicks != 0 {
				t.Fatalf("modes=%v result=%+v err=%v", modes, result, err)
			}
		})
	}
}

func TestExplicitHandoffOperatorDecision(t *testing.T) {
	for _, tc := range []struct {
		choice, result, source string
		count                  int
	}{
		{"attested", "passed", "operator-confirmed", 2}, {"skipped", "inconclusive", "operator-skipped", 2}, {"stopped", "inconclusive", "", 0},
	} {
		t.Run(tc.choice, func(t *testing.T) {
			human := step("expected-marker", "handoff")
			human.WaitMs = 60000
			j := journal(human, step("next", "assertVisible"))
			p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
			p.state = map[string]string{"next": "other visible marker"}
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				h.State = "completed"
				if tc.choice == "stopped" {
					h.State = "blocked"
				}
				h.Reply = &protocol.HandoffReply{Source: "admin", Decision: tc.choice}
				return h, now, nil
			}}
			result, err := e.Execute(t.Context(), p, &j)
			if err != nil || result == nil || result.Verdict != tc.result || j.Checkpoint != tc.count || len(p.taps) != 0 {
				t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v", result, err, j.Checkpoint, p.taps)
			}
			for _, ev := range j.Events {
				if ev.StepID == human.ID && ev.Kind == "step" && ev.CompletionSource != tc.source {
					t.Fatal(ev)
				}
			}
		})
	}
}
