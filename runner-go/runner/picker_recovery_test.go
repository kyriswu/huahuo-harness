package runner

import (
	"context"
	"slices"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type pickerReturnPhone struct {
	surfacePhone
	status      string
	statusReads int
}

func (p *pickerReturnPhone) IsLocked(context.Context) (bool, error) { return false, nil }
func (p *pickerReturnPhone) PickerReturnStatus(context.Context) (string, error) {
	p.statusReads++
	return p.status, nil
}

func TestPickerRecoveryKeepsOriginalRequestAndImportReceipt(t *testing.T) {
	for _, tc := range []struct {
		name, initial, returned, entry, wantNotice string
		auto                                       bool
	}{
		{"explicit cancellation and navigation-only entry", "clear", "cancelled", "选择文件", pickerCancelled, true},
		{"cancelled from import action needs human", "clear", "cancelled", "导入并提交", pickerCancelled, false},
		{"invalid file needs a different selection", "clear", "mismatch", "选择文件", pickerMismatch, false},
		{"delayed import without cancellation", "clear", "clear", "选择文件", "", false},
		{"old cancellation still on screen", "cancelled", "cancelled", "选择文件", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			action := step("open", "tap")
			action.TimeoutMs = 1500
			action.After = &protocol.Locator{Using: "id", Value: "imported"}
			action.Picker = &protocol.CasePicker{Kind: "file", Label: "sample.txt"}
			j := journal(action, step("imported", "assertVisible"))
			j.Assignment.Job.Recovery.MaxAttempts = 1
			p := &pickerReturnPhone{status: tc.initial}
			p.foreground = fixtureApp
			p.state = map[string]string{"open": tc.entry}
			p.matches = 2
			p.tap = func(context.Context, string) error { p.pickerVisible = true; return nil }
			wakeup := make(chan struct{}, 12)
			for i := 0; i < cap(wakeup); i++ {
				wakeup <- struct{}{}
			}
			e := Executor{Store: recoveryStore(t), ScreenChanged: wakeup}
			var id string
			opens, observed, imports := 0, 0, 0
			e.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if id == "" {
					id = h.RequestID
				} else if h.RequestID != id {
					t.Fatal("request replaced")
				}
				if mode == "observe" {
					observed++
				}
				if mode == "open" {
					opens++
					if opens == 1 {
						p.pickerVisible = false
						p.status = tc.returned
					}
					if opens >= 4 && imports == 0 {
						if tc.auto && len(p.taps) != 2 {
							t.Fatalf("original opener was not recovered: %v", p.taps)
						}
						// Operator opens the selector again when needed and supplies the correct item.
						p.pickerVisible = false
						p.status = "clear"
						p.state["imported"] = "sample.txt"
						imports++
					}
				}
				return h, now, nil
			}
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			r, err := e.Execute(ctx, p, &j)
			wantTaps := 1
			if tc.auto {
				wantTaps = 2
			}
			if err != nil || r == nil || r.Verdict != "passed" || j.Checkpoint != 2 || len(p.taps) != wantTaps || p.picked != "" || observed != 1 || imports != 1 {
				t.Fatalf("r=%+v err=%v i=%d opens=%d taps=%v observed=%d imports=%d", r, err, j.Checkpoint, opens, p.taps, observed, imports)
			}
			var notices []string
			for _, ev := range j.Events {
				if ev.Message == pickerCancelled || ev.Message == pickerMismatch {
					notices = append(notices, ev.Message)
				}
			}
			if tc.wantNotice == "" && len(notices) != 0 || tc.wantNotice != "" && !slices.Equal(notices, []string{tc.wantNotice}) {
				t.Fatal(notices)
			}
		})
	}
}

func TestUnacknowledgedPickerReopenIsNotRepeated(t *testing.T) {
	action := step("open", "tap")
	action.Picker = &protocol.CasePicker{Kind: "file", Label: "sample.txt"}
	action.After = &protocol.Locator{Using: "id", Value: "imported"}
	j := journal(action)
	j.Assignment.Job.Recovery.MaxAttempts = 1
	j.PendingStep, j.PendingTapProof, j.HandoffChallenge = action.ID, true, "picker"
	j.HandoffUntil = time.Now().Add(time.Minute).UnixMilli()
	j.HandoffID = "6fa3159b-7624-4727-bdab-20cbf1900474"
	j.PickerRecovery = pickerRecovery{ClearBeforeTap: true, Opener: "选择文件", Seen: true}
	p := &pickerReturnPhone{status: "cancelled"}
	p.foreground = fixtureApp
	p.state = map[string]string{"open": "选择文件"}
	p.tap = func(context.Context, string) error { return ErrDeviceDisconnected }
	e := Executor{Store: recoveryStore(t)}
	waiting := func() (bool, error) { return true, nil }
	if err := e.recoverPicker(t.Context(), p, &j, action, false, false, waiting); err != ErrDeviceDisconnected {
		t.Fatal(err)
	}
	journals, err := e.Store.Load()
	if err != nil || len(journals) != 1 || !journals[0].PickerRecovery.ReopenTried {
		t.Fatalf("missing durable intent: %v %+v", err, journals)
	}
	if err = e.recoverPicker(t.Context(), p, &journals[0], action, false, false, waiting); err != nil || len(p.taps) != 1 || journals[0].HandoffID != j.HandoffID {
		t.Fatalf("repeat %v %+v", err, p.taps)
	}
}

func TestPickerWaitOnlyReadsNewReturnNotices(t *testing.T) {
	action := step("open", "tap")
	action.Picker = &protocol.CasePicker{Kind: "file", Label: "sample.txt"}
	action.After = &protocol.Locator{Using: "id", Value: "imported"}
	j := journal(action)
	j.PendingStep, j.PendingTapProof, j.HandoffChallenge = action.ID, true, "picker"
	j.PickerRecovery = pickerRecovery{ClearBeforeTap: true, Seen: true}
	p := &pickerReturnPhone{status: "cancelled"}
	p.foreground = fixtureApp
	p.state = map[string]string{"open": "选择文件"}
	e := Executor{Store: recoveryStore(t)}
	recheck := false
	pending := func(ctx context.Context, visible bool) error {
		return e.recoverPicker(ctx, p, &j, action, visible, recheck, func() (bool, error) { return false, nil })
	}
	check := func(wantDone bool, reads int) {
		t.Helper()
		done, err := challengeCleared(t.Context(), p, &j, true, pending, nil)
		if err != nil || done != wantDone || p.statusReads != reads || len(p.taps) != 0 {
			t.Fatalf("done=%v reads=%d taps=%v err=%v", done, p.statusReads, p.taps, err)
		}
	}
	check(false, 1)
	check(false, 1)
	p.pickerVisible = true
	check(false, 1)
	p.pickerVisible, p.status = false, "mismatch"
	check(false, 2)
	check(false, 2)
	// Between probes the user reopened and cancelled the picker. Their explicit
	// recheck can update the hint without repeating the tap or the same event.
	recheck = true
	check(false, 3)
	before := len(j.Events)
	p.status = "cancelled"
	check(false, 4)
	check(false, 5)
	if len(j.Events) != before+1 || j.Events[before].Message != pickerCancelled {
		t.Fatalf("expected one new cancellation notice: %+v", j.Events[before:])
	}
	recheck = false
	check(false, 5)
	p.state["imported"] = "sample.txt"
	check(true, 5)
}
