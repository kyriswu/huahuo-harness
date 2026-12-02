package runner

import (
	"context"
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
