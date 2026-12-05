package runner

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func TestHandoffDistinguishesActionFromExistingState(t *testing.T) {
	for _, tc := range []struct {
		name                string
		verify, covered     bool
		hasStart, oldTarget bool
		failModel           bool
		want, source        string
	}{
		{name: "existing connection behind permission", verify: true, covered: true, oldTarget: true, want: "inconclusive"},
		{name: "connection prerequisite behind permission", covered: true, oldTarget: true, want: "passed"},
		{name: "already connected without waiting", verify: true, oldTarget: true, want: "inconclusive"},
		{name: "signed unpaired to paired", verify: true, hasStart: true, want: "passed", source: "observed-transition"},
		{name: "unsigned previous value", verify: true, want: "inconclusive"},
		{name: "signed start has become covered", verify: true, hasStart: true, covered: true, want: "inconclusive"},
		{name: "independent model assertion fails", verify: true, covered: true, oldTarget: true, failModel: true, want: "failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			initial, paired, model := "未配对", "已配对", "Fixture 03"
			action := step("pair", "handoff")
			action.VerifyAction, action.ExpectedText, action.WaitMs = tc.verify, &paired, 5000
			check := step("model", "assertText")
			check.ExpectedText, check.TimeoutMs = &model, 12
			steps := []protocol.Step{action, check}
			start := step("unpaired", "assertText")
			start.Target, start.ExpectedText = action.Target, &initial
			if tc.hasStart {
				steps = append([]protocol.Step{start}, steps...)
			}
			j := journal(steps...)
			p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
			p.state = map[string]string{"pair": initial, "model": model}
			if tc.oldTarget {
				p.state["pair"] = paired
			}
			if tc.failModel {
				p.state["model"] = "Fixture 04"
			}
			cover := func() {
				p.alert = &Alert{Kind: "permission", ContainsTarget: func(context.Context, protocol.Locator, *string) (bool, error) { return false, nil }}
			}
			if tc.covered && !tc.hasStart {
				cover()
			}
			var modes []string
			e := Executor{Store: recoveryStore(t), Publish: func(events []protocol.Event) {
				ev := events[len(events)-1]
				if tc.covered && ev.Kind == "step" && ev.StepID == start.ID {
					cover()
				}
			}, Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
				if id != action.ID {
					t.Fatalf("handoff for %s", id)
				}
				modes = append(modes, mode)
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					p.alert = nil
					p.state["pair"] = paired
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}}
			result, err := e.Execute(t.Context(), p, &j)
			wantModes := []string{"open", "observe"}
			if tc.oldTarget && !tc.covered {
				wantModes = []string{"observe"}
			}
			if err != nil || result == nil || result.Verdict != tc.want || !slices.Equal(modes, wantModes) || len(p.taps) != 0 {
				t.Fatalf("result=%+v err=%v modes=%v taps=%v", result, err, modes, p.taps)
			}
			if tc.failModel && result.StepID != check.ID || tc.want == "inconclusive" && result.StepID != action.ID {
				t.Fatalf("attributed to wrong step: %+v", result)
			}
			var handoffReceipt, modelReceipt bool
			for _, ev := range j.Events {
				if ev.Kind == "step" && ev.StepID == action.ID {
					handoffReceipt = true
					if ev.CompletionSource != tc.source || tc.verify && tc.source == "" && ev.Message != handoffStateOnly {
						t.Fatalf("wrong handoff receipt: %+v", ev)
					}
				}
				modelReceipt = modelReceipt || ev.Kind == "step" && ev.StepID == check.ID
			}
			if !handoffReceipt || modelReceipt == tc.failModel {
				t.Fatalf("missing per-step evidence: %+v", j.Events)
			}
		})
	}
}

func TestResumedHandoffRequiresItsOwnSavedStart(t *testing.T) {
	for _, savedStart := range []bool{false, true} {
		initial, paired := "未配对", "已配对"
		start, action := step("unpaired", "assertText"), step("pair", "handoff")
		start.Target, start.ExpectedText = action.Target, &initial
		action.VerifyAction, action.ExpectedText, action.WaitMs = true, &paired, 5000
		j := journal(start, action)
		p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
		p.state = map[string]string{"pair": initial}
		ctx, cancel := context.WithCancel(t.Context())
		e := Executor{Store: recoveryStore(t)}
		e.Handoff = func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
			h, now := challengeReceipt(&j, mode)
			if mode != "open" {
				t.Fatal(mode)
			}
			cancel()
			return h, now, nil
		}
		// An earlier signed assertion alone cannot backfill the start of an
		// already-open request if that control was obscured when it opened.
		e.Publish = func(events []protocol.Event) {
			if !savedStart && events[len(events)-1].StepID == start.ID {
				p.locked = true
			}
		}
		result, err := e.Execute(ctx, p, &j)
		if err != nil || result != nil {
			t.Fatalf("interruption: %+v, %v", result, err)
		}
		items, err := e.Store.Load()
		if err != nil || len(items) != 1 || items[0].HandoffID == "" || (items[0].HandoffActionEvidence == "start") != savedStart {
			t.Fatalf("unexpected saved start: %+v, %v", items, err)
		}
		j = items[0]
		p.locked = false
		p.state["pair"] = paired
		e.Handoff = func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
			if mode != "observe" {
				t.Fatal(mode)
			}
			h, now := challengeReceipt(&j, mode)
			return h, now, nil
		}
		result, err = e.Execute(t.Context(), p, &j)
		want := "inconclusive"
		if savedStart {
			want = "passed"
		}
		if err != nil || result == nil || result.Verdict != want {
			t.Fatalf("savedStart=%v result=%+v err=%v", savedStart, result, err)
		}
	}
}

type delayedActionFrame struct {
	explicitHandoffPhone
	delay time.Duration
}

func (p *delayedActionFrame) StateMarkerFrame(context.Context, []protocol.Locator) ([][]Element, error) {
	time.Sleep(p.delay)
	return [][]Element{{{Ref: "pair", Visible: true, Text: p.state["pair"]}}}, nil
}

func TestHandoffActionReceiptUsesTimeOfCorroboratingFrame(t *testing.T) {
	for _, delay := range []time.Duration{15 * time.Millisecond, 60 * time.Millisecond} {
		synctest.Test(t, func(t *testing.T) {
			initial, paired := "未配对", "已配对"
			start, action := step("unpaired", "assertText"), step("pair", "handoff")
			start.Target, start.ExpectedText = action.Target, &initial
			action.VerifyAction, action.ExpectedText = true, &paired
			j := journal(start, action)
			j.Checkpoint = 1
			j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: start.ID, Message: "起点已核实"}}
			j.VisualRecovery = VisualRecovery{Round: 1, AppliedRound: 1}
			j.HandoffActionEvidence = "start"
			j.HandoffID = "6fa3159b-7624-4727-bdab-20cbf1900474"
			began := time.Now()
			j.HandoffUntil = began.Add(50 * time.Millisecond).UnixMilli()
			p := &delayedActionFrame{delay: delay}
			p.foreground, p.state = fixtureApp, map[string]string{"pair": paired}
			ctx, cancel := context.WithCancel(t.Context())
			store := recoveryStore(t)
			attempts := 0
			e := Executor{Store: store, Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
				if mode != "observe" || j.HandoffProof == nil {
					t.Fatalf("lost receipt: mode=%s proof=%+v", mode, j.HandoffProof)
				}
				want := began.UnixMilli()
				if delay < 50*time.Millisecond {
					want = began.Add(delay).UnixMilli()
				}
				if observed := j.HandoffProof.ObservedAt; observed != want {
					t.Fatalf("delay=%v observedAt=%d want=%d", delay, observed, want)
				}
				attempts++
				if attempts == 1 {
					cancel()
					return protocol.Handoff{}, 0, context.Canceled
				}
				h, now := challengeReceipt(&j, mode)
				return h, now, nil
			}}
			result, err := e.Execute(ctx, p, &j)
			if result != nil || err != nil {
				t.Fatalf("lost reply should leave a resumable receipt: %+v, %v", result, err)
			}
			items, err := store.Load()
			if err != nil || len(items) != 1 {
				t.Fatal(items, err)
			}
			j = items[0]
			result, err = e.Execute(t.Context(), p, &j)
			want := "passed"
			if delay >= 50*time.Millisecond {
				want = "inconclusive"
			}
			if result == nil || err != nil || result.Verdict != want || attempts != 2 || j.Events[len(j.Events)-1].RecoveryReceipt != nil {
				t.Fatalf("result=%+v err=%v attempts=%d receipts=%+v", result, err, attempts, j.Events)
			}
		})
	}
}

func TestHandoffCrossPageRequiresNewUniqueDestination(t *testing.T) {
	const src = "//*[@label='准备页' or @name='准备页' or @value='准备页']"
	const dst = "//*[@label='结果页' or @name='结果页' or @value='结果页']"
	const uniqueDst = dst + "[count(" + dst + ")=1]"
	for _, tc := range []struct {
		name, source, verdict string
		rows                  int
	}{
		{"cross-page", "", "passed", 0},
		{"destination already exists", "", "inconclusive", 1},
		{"count wrapper hides duplicate destination", "", "inconclusive", 2},
		{"previous branch skipped", "branch-not-taken", "inconclusive", 0},
		{"previous assertion attested", "operator-confirmed", "inconclusive", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start, action := step("from", "assertVisible"), step("until", "handoff")
			start.Target = protocol.Locator{Using: "xpath", Value: src}
			action.Target = protocol.Locator{Using: "xpath", Value: uniqueDst}
			action.VerifyAction, action.WaitMs = true, 6000
			j := journal(start, action)
			j.Checkpoint = 1
			j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: start.ID, CompletionSource: tc.source, Message: "Step completed."}}
			p := &crossPagePhone{source: src, end: dst, guardedEnd: uniqueDst, sourceVisible: true, endCount: tc.rows}
			p.foreground = fixtureApp
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					p.sourceVisible, p.endCount = false, 1
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}}
			result, err := e.Execute(t.Context(), p, &j)
			if err != nil || result == nil || result.Verdict != tc.verdict {
				t.Fatalf("result=%+v err=%v events=%+v", result, err, j.Events)
			}
		})
	}
}

type crossPagePhone struct {
	explicitHandoffPhone
	source, end, guardedEnd string
	sourceVisible           bool
	endCount                int
	lost                    bool
}

func (p *crossPagePhone) Find(ctx context.Context, loc protocol.Locator) ([]Element, error) {
	if p.lost {
		return nil, ErrSessionLost
	}
	switch {
	case loc.Value == p.source && p.sourceVisible:
		return []Element{{Ref: "from", Visible: true}}, nil
	case loc.Value == p.end || loc.Value == p.guardedEnd && p.endCount == 1:
		return slices.Repeat([]Element{{Ref: "to", Visible: true}}, p.endCount), nil
	}
	return nil, nil
}

func TestHandoffCrossPageReconnectKeepsFirstOpenBoundary(t *testing.T) {
	for _, loss := range []string{"before open", "after open", "lost open reply without baseline"} {
		t.Run(loss, func(t *testing.T) {
			start, action := step("source", "assertVisible"), step("destination", "handoff")
			action.VerifyAction, action.WaitMs = true, 5000
			j := journal(start, action)
			j.Checkpoint = 1
			j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: start.ID, Message: "Step completed."}}
			p := &crossPagePhone{source: start.Target.Value, end: action.Target.Value, sourceVisible: true, lost: loss == "before open"}
			p.foreground = fixtureApp
			if loss == "lost open reply without baseline" {
				p.locked = true
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var modes []string
			disconnected := false
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
				modes = append(modes, mode)
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					if !disconnected && loss == "lost open reply without baseline" {
						cancel()
						return protocol.Handoff{}, 0, context.Canceled
					}
					p.sourceVisible, p.endCount = false, 1
					p.lost = !disconnected && loss == "after open"
					h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
				}
				return h, now, nil
			}}
			result, err := e.Execute(ctx, p, &j)
			if result != nil || loss != "lost open reply without baseline" && !errors.Is(err, ErrSessionLost) {
				t.Fatal(result, err)
			}
			saved, err := e.Store.Load()
			if err != nil || len(saved) != 1 {
				t.Fatal(saved, err)
			}
			j = saved[0]
			switch loss {
			case "before open":
				if len(modes) != 0 || j.HandoffID != "" || j.HandoffActionEvidence != "before-open" {
					t.Fatalf("opened before reconnect: %+v", j)
				}
			case "after open":
				if !slices.Equal(modes, []string{"open"}) || j.HandoffID == "" || j.HandoffActionEvidence != "start" {
					t.Fatalf("lost original baseline: %+v", j)
				}
			case "lost open reply without baseline":
				if len(modes) != 1 || j.HandoffID != "" || j.HandoffActionEvidence != "" {
					t.Fatalf("possible late baseline: %+v", j)
				}
			}
			disconnected, p.lost, p.locked = true, false, false
			result, err = e.Execute(t.Context(), p, &j)
			want := "passed"
			if loss == "lost open reply without baseline" {
				want = "inconclusive"
			}
			if err != nil || result == nil || result.Verdict != want {
				t.Fatalf("result=%+v err=%v modes=%v", result, err, modes)
			}
		})
	}
}

// A numbered Flutter tab is visible to the semantic reader but not Find's
// literal XPath. Only the selected member proves arrival on its page.
type handoffTabPhone struct {
	explicitHandoffPhone
	selected map[string]bool
}

func (p *handoffTabPhone) ReadProofTarget(_ context.Context, target protocol.Locator) ([]Element, error) {
	_, label := exactPageXPath(target.Value)
	if p.selected[label] {
		return []Element{{Ref: label, Visible: true, Text: label}}, nil
	}
	return nil, nil
}
func TestCrossPageHandoffUsesSelectedTabForBothFrames(t *testing.T) {
	const src = "//*[@label='目录' or @name='目录' or @value='目录']"
	const dst = "//*[@label='书架' or @name='书架' or @value='书架']"
	start, action := step("source", "assertVisible"), step("destination", "handoff")
	start.Target = protocol.Locator{Using: "xpath", Value: src}
	action.Target = protocol.Locator{Using: "xpath", Value: dst + "[count(" + dst + ")=1]"}
	action.VerifyAction, action.WaitMs = true, 5000
	j := journal(start, action)
	j.Checkpoint = 1
	j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: start.ID, Message: "Step completed."}}
	p := &handoffTabPhone{selected: map[string]bool{"目录": true, "书架": true}}
	p.foreground = fixtureApp
	atStart := func() bool {
		got, err := handoffActionFrame(t.Context(), p, &j, start, &action.Target)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if atStart() {
		t.Fatal("a selected destination was mistaken for an absent label")
	}
	delete(p.selected, "书架")
	if !atStart() {
		t.Fatal("missed the selected source tab")
	}
	p.locked = true
	if atStart() {
		t.Fatal("read a tab behind the lock screen")
	}
	p.locked = false
	p.alert = &Alert{Kind: "permission"}
	if atStart() {
		t.Fatal("read a tab covered by a permission prompt")
	}
	p.alert = nil
	e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		if mode == "open" {
			p.selected = map[string]bool{"书架": true}
			h.Reply = &protocol.HandoffReply{Decision: "recheck", Source: "admin"}
		}
		return h, now, nil
	}}
	result, err := e.Execute(t.Context(), p, &j)
	if result == nil || err != nil || result.Verdict != "passed" || j.Events[len(j.Events)-1].CompletionSource != "observed-transition" {
		t.Fatalf("result=%+v err=%v events=%+v", result, err, j.Events)
	}
}
