package runner

import (
	"context"
	"reflect"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type branchPhone struct {
	*simulatedSession
	frame [][]Element
	reads int
}

func (p *branchPhone) StateMarkerFrame(context.Context, []protocol.Locator) ([][]Element, error) {
	p.reads++
	return p.frame, nil
}

type changingBranchPage struct {
	documentEvidencePhone
	visible []bool
}

func (p *changingBranchPage) Find(context.Context, protocol.Locator) ([]Element, error) {
	show := p.visible[0]
	p.visible = p.visible[1:]
	if show {
		return []Element{{Ref: "visible", Visible: true}}, nil
	}
	return nil, nil
}

func TestSequentialBranchReadMustRemainExclusive(t *testing.T) {
	markers := []protocol.Locator{{Using: "id", Value: "one"}, {Using: "id", Value: "two"}}
	for _, tc := range []struct {
		reads []bool
		want  string
	}{
		{[]bool{false, true, true, false}, "second"},
		{[]bool{false, true, true, true}, ""},
		{[]bool{true, false, true, false}, ""},
	} {
		phone := &changingBranchPage{documentEvidencePhone{&recoverySession{foreground: fixtureApp}}, tc.reads}
		frame, err := branchFrame(context.Background(), phone, fixtureApp, markers)
		if err != nil || visibleBranch(frame) != tc.want {
			t.Fatalf("reads %v: selection %q, err %v", tc.reads, visibleBranch(frame), err)
		}
	}
}

func TestBusinessBranchReadsBothMarkersAndNeverDispatchesTheOtherTap(t *testing.T) {
	mark := []Element{{Visible: true, Ref: "marker"}}
	for _, tc := range []struct {
		name      string
		frame     [][]Element
		path, tap string
	}{
		{"first", [][]Element{mark, nil}, "first", "open-one"}, {"second", [][]Element{nil, mark}, "second", "open-two"},
		{"both", [][]Element{mark, mark}, "", ""}, {"neither", [][]Element{nil, nil}, "", ""}, {"unreadable", nil, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			decision := step("choose", "branch")
			alt := protocol.Locator{Using: "id", Value: "marker-two"}
			decision.Alternative, decision.FirstSteps, decision.SecondSteps, decision.TimeoutMs = &alt, 1, 1, 30
			one, two, join := step("open-one", "tap"), step("open-two", "tap"), step("finished", "assertVisible")
			one.After, two.After = &join.Target, &join.Target
			run := journal(decision, one, two, join)
			store := recoveryStore(t)
			phone := &branchPhone{simulatedSession: &simulatedSession{state: map[string]string{one.ID: "", two.ID: ""}}, frame: tc.frame}
			phone.tap = func(context.Context, string) error { phone.state[join.ID] = "ready"; return nil }
			exec := Executor{Store: store}
			result, err := exec.Execute(context.Background(), phone, &run)
			if err != nil || result == nil {
				t.Fatalf("result=%v err=%v", result, err)
			}
			if tc.path == "" {
				if result.Verdict != "inconclusive" || run.Checkpoint != 0 || len(phone.taps) > 0 {
					t.Fatalf("ambiguous path: %+v checkpoint=%d taps=%v", result, run.Checkpoint, phone.taps)
				}
				return
			}
			if result.Verdict != "passed" || !reflect.DeepEqual(phone.taps, []string{tc.tap}) || phone.reads != 1 {
				t.Fatalf("result=%+v taps=%v reads=%d", result, phone.taps, phone.reads)
			}
			var choice, skipped string
			for _, e := range run.Events {
				if e.BranchPath != "" {
					choice = e.BranchPath
				}
				if e.CompletionSource == "branch-not-taken" {
					skipped = e.StepID
				}
			}
			if choice != tc.path || skipped == "" || skipped == tc.tap {
				t.Fatalf("receipts: %+v", run.Events)
			}
			// Restore the actual persisted decision, then present the opposite starting screen.
			restored := journal(decision, one, two, join)
			for _, e := range run.Events {
				restored.Events = append(restored.Events, e)
				if e.BranchPath != "" {
					break
				}
			}
			restored.Checkpoint = 1
			if err := store.Save(&restored); err != nil {
				t.Fatal(err)
			}
			saved, err := store.Load()
			if err != nil {
				t.Fatal(err)
			}
			delete(phone.state, join.ID)
			phone.taps = nil
			phone.frame = [][]Element{nil, nil}
			result, err = exec.Execute(context.Background(), phone, &saved[0])
			if err != nil || result == nil || result.Verdict != "passed" || phone.reads != 1 || !reflect.DeepEqual(phone.taps, []string{tc.tap}) {
				t.Fatalf("restore=%+v err=%v reads=%d taps=%v", result, err, phone.reads, phone.taps)
			}
		})
	}
}

func TestBranchReadsSelectedTabThroughProofReader(t *testing.T) {
	markers := []protocol.Locator{
		{Using: "xpath", Value: "//*[@label='目录' or @name='目录' or @value='目录']"},
		{Using: "xpath", Value: "//*[@label='书架' or @name='书架' or @value='书架']"},
	}
	phone := &handoffTabPhone{selected: map[string]bool{"目录": true}}
	phone.foreground = fixtureApp
	check := func(want string) {
		t.Helper()
		frame, err := branchFrame(t.Context(), phone, fixtureApp, markers)
		if err != nil || visibleBranch(frame) != want {
			t.Fatalf("selection=%q, err=%v; want %q", visibleBranch(frame), err, want)
		}
	}
	check("first")
	phone.selected["书架"] = true
	check("both")
	delete(phone.selected, "目录")
	check("second")
	phone.locked = true
	check("")
	phone.locked, phone.alert = false, &Alert{Kind: "permission"}
	check("")
}
