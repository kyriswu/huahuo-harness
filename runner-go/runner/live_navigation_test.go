package runner

import (
	"bytes"
	"context"
	"image/color"
	"slices"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type liveTabPhone struct {
	*navigationPhone
	tabs  map[string]protocol.Locator
	reads int
}

func (s *liveTabPhone) LiveNavigationTabs(context.Context) (map[string]protocol.Locator, error) {
	s.reads++
	return s.tabs, nil
}

func (s *liveTabPhone) Find(ctx context.Context, locator protocol.Locator) ([]Element, error) {
	if locator.Using == "native tab" {
		if s.tabs[locator.Value] == locator {
			return []Element{{Ref: "tab:" + locator.Value, Visible: true}}, nil
		}
		return nil, nil
	}
	return s.navigationPhone.Find(ctx, locator)
}

func TestLiveNavigationRechecksRolesAndOriginalAssertion(t *testing.T) {
	for _, tc := range []struct {
		name, mode        string
		wantPass, wantTap bool
	}{
		{"verified target", "target", true, true},
		{"landing on a tab alone cannot pass", "no-target", false, true},
		{"role changed during model call with identical pixels", "stale", false, false},
		{"target arrived during model call", "early", true, false},
		{"role changed after journal sync", "after-intent", false, false},
		{"cloud suggested an unobserved tab", "unoffered", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Recovery.DiscoverNavigation = true
			native := &liveTabPhone{navigationPhone: phone, tabs: map[string]protocol.Locator{
				"我的": {Using: "native tab", Value: "我的"}, "用户消息": {Using: "native tab", Value: "用户消息"},
			}}
			if tc.mode == "stale" {
				// Even if the same name was also approved explicitly, never
				// substitute an unrelated button for the observed native tab.
				native.label = "设置"
				j.Assignment.Job.Recovery.NavigationLabels = []string{"设置"}
				native.tabs = map[string]protocol.Locator{"设置": {Using: "native tab", Value: "设置"}}
			}
			phone.tap = func(_ context.Context, ref string) error {
				if tc.mode == "target" {
					phone.state["record-list"] = "我的录音"
				}
				return nil
			}
			calls := 0
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				calls++
				if calls > 1 {
					return protocol.VisionAssessment{Decision: "report"}, nil
				}
				if !slices.Contains(r.NavigationLabels, native.label) || slices.Contains(r.NavigationLabels, "用户消息") {
					t.Fatalf("offered %+v", r.NavigationLabels)
				}
				target := native.label
				switch tc.mode {
				case "stale":
					native.tabs = nil
				case "early":
					phone.state["record-list"] = "我的录音"
				case "unoffered":
					target = "发现"
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: target}, nil
			}}
			if tc.mode == "after-intent" {
				e.Publish = func(events []protocol.Event) {
					if strings.Contains(events[len(events)-1].Message, "已记录导航意图") {
						native.tabs = nil
					}
				}
			}
			result, err := e.Execute(t.Context(), native, &j)
			if err != nil || result == nil || (result.Verdict == "passed") != tc.wantPass || calls < 1 {
				t.Fatalf("result=%+v err=%v calls=%d", result, err, calls)
			}
			if tc.wantTap && (!slices.Equal(phone.taps, []string{"tab:我的"}) || native.reads < 2) ||
				!tc.wantTap && len(phone.taps) != 0 {
				t.Fatalf("taps=%v reads=%d", phone.taps, native.reads)
			}
		})
	}
}

func TestLiveNavigationOnlyForSignedReadSteps(t *testing.T) {
	for _, tc := range []struct {
		name, action, observedAction string
		enabled, want                bool
	}{
		{"old job", "assertText", "assertText", false, false},
		{"wait", "wait", "wait", true, true},
		{"visible", "assertVisible", "assertVisible", true, true},
		{"tap", "tap", "tap", true, false},
		{"synthetic postcondition", "tap", "wait", true, false},
		{"manual action", "handoff", "wait", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Recovery.DiscoverNavigation = tc.enabled
			j.Assignment.Job.Steps[0].Action = tc.action
			observed := j.Assignment.Job.Steps[0]
			observed.Action = tc.observedAction
			native := &liveTabPhone{navigationPhone: phone, tabs: map[string]protocol.Locator{"我的": {Using: "native tab", Value: "我的"}}}
			recovery := stepRecovery{session: native, journal: &j, step: observed, executor: Executor{Store: recoveryStore(t), Vision: func(_ context.Context, req protocol.VisionRequest) (protocol.VisionAssessment, error) {
				if slices.Contains(req.NavigationLabels, "我的") != tc.want {
					t.Fatalf("other step advertised labels: %v", req.NavigationLabels)
				}
				return protocol.VisionAssessment{Decision: "report"}, nil
			}}}
			_, err := recovery.assess(t.Context(), "missing-target", nil)
			if err != nil || (native.reads > 0) != tc.want {
				t.Fatalf("read=%d err=%v", native.reads, err)
			}
		})
	}
}

func TestLiveNavigationTwoUnscriptedTabsShareOneBusinessCheckpoint(t *testing.T) {
	for _, found := range []bool{true, false} {
		t.Run(map[bool]string{true: "original assertion present", false: "original assertion missing"}[found], func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 3, DiscoverNavigation: true}
			tabs := func(label string) map[string]protocol.Locator {
				return map[string]protocol.Locator{label: {Using: "native tab", Value: label}}
			}
			native := &liveTabPhone{navigationPhone: phone, tabs: tabs("社区精选")}
			frames := [][]byte{recoveryTestFrame(t, color.Black, color.White), recoveryTestFrame(t, color.White, color.White), recoveryTestFrame(t, color.Gray{128}, color.White)}
			stage := 0
			phone.screenshot = func() ([]byte, error) { return frames[stage], nil }
			phone.tap = func(_ context.Context, ref string) error {
				stage++
				switch stage {
				case 1:
					if ref != "tab:社区精选" {
						t.Fatal(ref)
					}
					native.tabs = tabs("我的")
				case 2:
					if ref != "tab:我的" {
						t.Fatal(ref)
					}
					native.tabs = nil
					if found {
						phone.state["record-list"] = "我的录音"
					}
				default:
					t.Fatalf("unexpected extra tap %s", ref)
				}
				if j.Checkpoint != 0 {
					t.Fatal("navigation advanced business step")
				}
				return nil
			}
			var rounds []int
			store := recoveryStore(t)
			e := Executor{Store: store, Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				rounds = append(rounds, r.Round)
				if j.Checkpoint != 0 || len(j.Assignment.Job.Steps) != 1 || r.StepID != "record-list" || r.Round != stage+1 {
					t.Fatalf("changed case/checkpoint: checkpoint=%d req=%+v", j.Checkpoint, r)
				}
				if stage == 2 {
					return protocol.VisionAssessment{Decision: "report"}, nil
				}
				caption := []string{"社区精选", "我的"}[stage]
				label := protocol.LiveTabChoice(j.Assignment.Job.RunID, r.StepID, caption)
				if caption != label && slices.Contains(r.NavigationLabels, caption) {
					t.Fatal("private caption in request")
				}
				if !slices.Contains(r.NavigationLabels, label) || slices.Contains(r.NavigationLabels, protocol.LiveTabChoice(j.Assignment.Job.RunID, r.StepID, []string{"我的", "社区精选"}[stage])) {
					t.Fatalf("stale page candidates in round %d: %v", r.Round, r.NavigationLabels)
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: label}, nil
			}}
			result, err := e.Execute(t.Context(), native, &j)
			wantRounds := []int{1, 2, 3}
			wantCheckpoint := 0
			if found {
				wantRounds = []int{1, 2}
				wantCheckpoint = 1
			}
			if err != nil || result == nil || (result.Verdict == "passed") != found || j.Checkpoint != wantCheckpoint ||
				!slices.Equal(rounds, wantRounds) || !slices.Equal(phone.taps, []string{"tab:社区精选", "tab:我的"}) {
				t.Fatalf("result=%v err=%v checkpoint=%d rounds=%v taps=%v", result, err, j.Checkpoint, rounds, phone.taps)
			}
		})
	}
}

func TestLiveNavigationDoesNotNavigateAfterEarlierCheckpoint(t *testing.T) {
	for _, preceding := range []string{"tap", "assertVisible"} {
		t.Run(preceding, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Recovery.DiscoverNavigation = true
			j.Assignment.Job.Steps = append([]protocol.Step{step("previous", preceding)}, j.Assignment.Job.Steps...)
			j.Checkpoint = 1
			j.Events = []protocol.Event{{Sequence: 1, StepID: "previous", Kind: "step"}}
			native := &liveTabPhone{navigationPhone: phone, tabs: map[string]protocol.Locator{"我的": {Using: "native tab", Value: "我的"}}}
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				if slices.Contains(r.NavigationLabels, "我的") {
					t.Fatal("later assertion acquired an unapproved route")
				}
				return protocol.VisionAssessment{Decision: "report"}, nil
			}}
			result, err := e.Execute(t.Context(), native, &j)
			if err != nil || result == nil || result.Verdict == "passed" || j.Checkpoint != 1 || native.reads != 0 || len(phone.taps) != 0 {
				t.Fatalf("result=%v err=%v checkpoint=%d reads=%d taps=%v", result, err, j.Checkpoint, native.reads, phone.taps)
			}
		})
	}
}

func TestLiveNavigationExplicitScopeIncludesOnlySignedIDs(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.IOS, "我的")
	goal := j.Assignment.Job.Steps[0]
	j.Assignment.Job.Steps = []protocol.Step{step("opening", "assertVisible"), goal, step("review", "assertText")}
	j.Assignment.Job.Recovery.DiscoverNavigation = true
	j.Assignment.Job.Recovery.NavigationStepIDs = []string{goal.ID}
	phone.state["opening"] = "已到达"
	native := &liveTabPhone{navigationPhone: phone, tabs: map[string]protocol.Locator{"我的": {Using: "native tab", Value: "我的"}}}
	e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		if slices.Contains(r.NavigationLabels, "我的") != (r.StepID == goal.ID) {
			t.Fatal(r.StepID, r.NavigationLabels)
		}
		if r.StepID == goal.ID {
			return protocol.VisionAssessment{Decision: "navigate", TargetText: "我的"}, nil
		}
		return protocol.VisionAssessment{Decision: "report"}, nil
	}}
	for i, s := range j.Assignment.Job.Steps {
		j.Checkpoint = i
		rec := stepRecovery{journal: &j, step: s}
		if rec.liveNavigationEnabled() != (i == 1) {
			t.Fatal("wrong signed scope", i)
		}
	}
	j.Checkpoint = 0
	phone.tap = func(_ context.Context, ref string) error { phone.state[goal.ID] = "我的录音"; return nil }
	result, err := e.Execute(t.Context(), native, &j)
	if err != nil || result == nil || result.Verdict == "passed" || j.Checkpoint != 2 || !slices.Equal(phone.taps, []string{"tab:我的"}) {
		t.Fatalf("result=%v err=%v checkpoint=%d reads=%d taps=%v", result, err, j.Checkpoint, native.reads, phone.taps)
	}
}

func TestLiveNavigationRejectsMalformedSignedScope(t *testing.T) {
	for _, tc := range []struct {
		name    string
		enabled bool
		ids     []string
		want    bool
	}{
		{"legacy", false, nil, true}, {"default", true, nil, true}, {"approved read", true, []string{"record-list"}, true},
		{"empty explicit", true, []string{}, false}, {"disabled", false, []string{"record-list"}, false},
		{"unknown", true, []string{"missing"}, false}, {"action", true, []string{"pay"}, false},
		{"duplicate", true, []string{"record-list", "record-list"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Steps = append(j.Assignment.Job.Steps, step("pay", "tap"))
			j.Assignment.Job.Recovery.DiscoverNavigation = tc.enabled
			j.Assignment.Job.Recovery.NavigationStepIDs = tc.ids
			if (j.validate() == nil) != tc.want {
				t.Fatal("unexpected journal scope", tc.ids)
			}
		})
	}
}

func TestLiveNavigationResumeRebuildsCandidatesAndChecksFreshDigest(t *testing.T) {
	for _, changed := range []bool{false, true} {
		t.Run(map[bool]string{false: "stable", true: "same pixels new role"}[changed], func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1, DiscoverNavigation: true}
			native := &liveTabPhone{navigationPhone: phone, tabs: map[string]protocol.Locator{"我的": {Using: "native tab", Value: "我的"}}}
			store := recoveryStore(t)
			ctx, cancel := context.WithCancel(t.Context())
			var reserved protocol.VisionRequest
			e := Executor{Store: store, Vision: func(ctx context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				reserved = r
				cancel() // Lost the cloud response before recording any tap.
				return protocol.VisionAssessment{}, ctx.Err()
			}}
			result, err := e.Execute(ctx, native, &j)
			cancel()
			restored, loadErr := store.Load()
			if err != nil || result != nil || loadErr != nil || len(restored) != 1 || !restored[0].VisualRecovery.AwaitingDecision || len(native.taps) != 0 {
				t.Fatal(result, err, loadErr, native.taps)
			}
			if changed {
				native.tabs = nil
			}
			phone.tap = func(_ context.Context, _ string) error { phone.state["record-list"] = "我的录音"; return nil }
			e.Vision = func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				if !r.Resume || r.Round != reserved.Round || !bytes.Equal(r.Screenshot, reserved.Screenshot) {
					t.Fatal("incorrect resume observation")
				}
				if !slices.Equal(r.NavigationLabels, reserved.NavigationLabels) {
					return protocol.VisionAssessment{}, &cloud.StatusError{Operation: "vision", Status: 409}
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: "我的"}, nil
			}
			result, err = e.Execute(t.Context(), native, &restored[0])
			if err != nil || result == nil || (result.Verdict == "passed") == changed || changed && len(native.taps) != 0 || !changed && !slices.Equal(native.taps, []string{"tab:我的"}) {
				t.Fatalf("result=%v err=%v taps=%v", result, err, native.taps)
			}
		})
	}
}

type destinationTabPhone struct {
	*liveTabPhone
	evidence []Element
}

func (p *destinationTabPhone) Find(ctx context.Context, loc protocol.Locator) ([]Element, error) {
	if loc.Using == "id" && loc.Value == "我的" {
		return slices.Clone(p.evidence), nil
	}
	return p.liveTabPhone.Find(ctx, loc)
}
func (p *destinationTabPhone) ReadNavigationDestination(ctx context.Context, loc protocol.Locator) ([]Element, error) {
	items, err := p.Find(ctx, loc)
	if _, ok := p.tabs["我的"]; ok {
		items = slices.DeleteFunc(items, func(item Element) bool { return item.Ref == "tab:我的" })
	}
	return items, err
}

func TestLiveNavigationDestinationDistinguishesEntryFromArrival(t *testing.T) {
	entry := Element{Ref: "tab:我的", Text: "我的", Visible: true}
	heading := Element{Ref: "title:我的", Text: "我的", Visible: true}
	for _, tc := range []struct {
		name                                          string
		discover, hasHeading, land, wantPass, wantTap bool
	}{
		{"same-name entry then verified heading", true, false, true, true, true},
		{"entry alone after attempted navigation fails", true, false, false, false, true},
		{"independent heading beside the unselected tab", true, true, false, true, false},
		{"legacy assertVisible still checks the control", false, false, false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "我的")
			j.Assignment.Job.Steps = []protocol.Step{step("my-account", "assertVisible")}
			j.Assignment.Job.Steps[0].Target.Value = "我的"
			j.Assignment.Job.Steps[0].TimeoutMs = 10
			j.Assignment.Job.Recovery = protocol.Recovery{DiscoverNavigation: tc.discover, MaxAttempts: 1}
			native := &destinationTabPhone{liveTabPhone: &liveTabPhone{navigationPhone: phone, tabs: map[string]protocol.Locator{"我的": {Using: "native tab", Value: "我的"}}}, evidence: []Element{entry}}
			if tc.hasHeading {
				native.evidence = append(native.evidence, heading)
			}
			phone.tap = func(ctx context.Context, ref string) error {
				if tc.land {
					native.evidence = []Element{heading}
					native.tabs = nil
				}
				return nil
			}
			calls := 0
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				calls++
				if r.StepID != "my-account" || r.Kind != "missing-target" || !slices.Contains(r.NavigationLabels, "我的") {
					t.Fatal(r)
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: "我的"}, nil
			}}
			result, err := e.Execute(t.Context(), native, &j)
			if err != nil || result == nil || (result.Verdict == "passed") != tc.wantPass || (len(phone.taps) == 1) != tc.wantTap || (calls == 1) != tc.wantTap {
				t.Fatalf("result=%v err=%v checkpoint=%d taps=%v calls=%d", result, err, j.Checkpoint, phone.taps, calls)
			}
		})
	}
}
