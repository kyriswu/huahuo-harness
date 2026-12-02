package runner

import (
	"context"
	"errors"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type focusReceiptPhone struct {
	evidencePhone
	visible bool
	checks  int
}

func (p *focusReceiptPhone) TapWithFocusReceipt(ctx context.Context, ref string, _ protocol.Locator) (func(context.Context) bool, error) {
	if err := p.Tap(ctx, ref); err != nil {
		return nil, err
	}
	return func(ctx context.Context) bool {
		p.checks++
		return p.visible && ctx.Err() == nil
	}, nil
}

func TestFocusReceiptChecksScreenWithoutReplayingTap(t *testing.T) {
	for _, scenario := range []struct {
		name      string
		readError error
		visible   bool
		checks    int
	}{
		{"body caret visible", ErrSessionLost, true, 1},
		{"body caret not visible", ErrSessionLost, false, 1},
		{"tree readable but focus is elsewhere", nil, true, 0},
		{"device disconnected", ErrDeviceDisconnected, true, 0},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "资产首页")
			start := step("focus", "tap")
			after := protocol.Locator{Using: "xpath", Value: "//*[@content-desc='正文' and @focused='true']"}
			start.After = &after
			next := step("editor", "assertVisible")
			j.Assignment.Job.Steps = []protocol.Step{start, next}
			phone.state[start.ID], phone.state[next.ID] = "写点什么", "编辑器"
			p := &focusReceiptPhone{visible: scenario.visible, evidencePhone: evidencePhone{
				navigationPhone: phone,
				read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
					if l == after {
						if len(phone.taps) > 0 {
							return nil, scenario.readError
						}
						return nil, nil
					}
					return phone.Find(ctx, l)
				},
			}}
			result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
			success := scenario.checks == 1 && scenario.visible
			if len(phone.taps) != 1 || p.checks != scenario.checks || (j.Checkpoint == 2) != success {
				t.Fatalf("result=%v err=%v checkpoint=%d taps=%v screen checks=%d", result, err, j.Checkpoint, phone.taps, p.checks)
			}
			if success {
				var recorded bool
				for _, event := range j.Events {
					recorded = recorded || event.Kind == "recovery" && strings.Contains(event.Message, "光标")
				}
				if err != nil || result == nil || result.Verdict != "passed" || !recorded {
					t.Fatalf("successful screen verification wasn't recorded: %v %v %+v", result, err, j.Events)
				}
			} else if scenario.readError != nil && !errors.Is(err, scenario.readError) {
				t.Fatalf("unverified case lost its original error: %v", err)
			}
		})
	}
}
