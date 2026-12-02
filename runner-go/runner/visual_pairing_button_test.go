package runner

import (
	"context"
	"errors"
	"image/color"
	"testing"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

func TestVisualReportRequestsPairingButtonAndRechecksOriginalTarget(t *testing.T) {
	for _, scenario := range []string{"paired", "unreadable tree", "covered target", "review only", "different screen", "already visible", "operator cannot finish", "stale request", "write step", "plain report"} {
		t.Run(scenario, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "")
			expected := "03 号硬件已连接"
			check := step("pair-status", "assertText")
			check.TimeoutMs, check.ExpectedText = 12, &expected
			if scenario == "write step" {
				check.Action, check.ExpectedText = "tap", nil
			}
			j.Assignment.Job.Steps = []protocol.Step{check}
			j.Assignment.Job.Recovery.MaxAttempts = 1
			j.Assignment.Job.HumanWaitMs = 5000
			wakes := make(chan struct{}, 3)
			opens, polls, observed, visions := 0, 0, 0, 0
			device := evidencePhone{navigationPhone: phone}
			if scenario == "unreadable tree" {
				device.read = func(ctx context.Context, target protocol.Locator) ([]Element, error) {
					if polls == 0 {
						return nil, ErrUIUnavailable
					}
					return phone.Find(ctx, target)
				}
			}
			e := Executor{Store: recoveryStore(t), ScreenChanged: wakes}
			e.Vision = func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
				visions++
				assessment := protocol.VisionAssessment{Decision: "report", Disposition: "pairing-button", Reason: "请测试员按一下硬件配对键。"}
				switch scenario {
				case "review only":
					assessment.Disposition = "needs-review"
				case "plain report":
					assessment.Disposition, assessment.Reason = "", "已读到目标应用，未找到预期控件。"
				case "different screen":
					phone.screenshot = func() ([]byte, error) { return recoveryTestFrame(t, color.White, color.White), nil }
				case "already visible":
					phone.state[check.ID] = expected
				}
				return assessment, nil
			}
			e.Handoff = func(_ context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
				if j.HandoffChallenge != "pairing-button" || stepID != check.ID {
					t.Fatalf("wrong request %q on %q", j.HandoffChallenge, stepID)
				}
				h := handoffStatus(&j, "waiting")
				h.StepID = stepID
				switch mode {
				case "open":
					if scenario == "stale request" {
						return protocol.Handoff{}, 0, &cloud.StatusError{Status: 412}
					}
					if j.HandoffID == "" {
						opens++
						phone.state[check.ID] = "另一台硬件已连接"
						if scenario == "covered target" {
							phone.state[check.ID] = expected
							phone.alert = &Alert{Text: expected, Buttons: []string{"关闭"}, ContainsTarget: func(context.Context, protocol.Locator, *string) (bool, error) {
								return true, nil
							}}
						}
					} else {
						polls++
						if scenario == "paired" || scenario == "unreadable tree" || scenario == "covered target" {
							phone.alert = nil
							phone.state[check.ID] = expected
						}
					}
					if scenario == "operator cannot finish" {
						h.Reply = &protocol.HandoffReply{Decision: "blocked"}
					}
					wakes <- struct{}{}
				case "observe":
					if j.HandoffProof == nil || phone.state[check.ID] != expected || phone.alert != nil {
						t.Fatalf("closed without verified condition, proof=%v phone=%v", j.HandoffProof, phone.state)
					}
					observed++
					h.State = "completed"
				case "expire":
					h.State = "blocked"
				}
				return h, time.Now().UnixMilli(), nil
			}
			result, err := e.Execute(t.Context(), device, &j)
			want, wantOpens, wantObserved := "inconclusive", 0, 0
			switch scenario {
			case "paired", "unreadable tree", "covered target":
				want, wantOpens, wantObserved = "passed", 1, 1
				if polls == 0 {
					t.Fatal("did not wait for the assigned device")
				}
			case "already visible":
				want = "passed"
			case "plain report":
				want = "failed"
			case "operator cannot finish":
				want, wantOpens = "blocked", 1
			}
			if err != nil || result == nil || result.Verdict != want || visions != 1 || opens != wantOpens || observed != wantObserved || len(phone.taps) != 0 {
				t.Fatalf("result=%+v err=%v visions=%d opens=%d observed=%d taps=%v", result, err, visions, opens, observed, phone.taps)
			}
		})
	}
}

func TestLegacyVisualReportUsesOriginalReasonAndLocalEvidence(t *testing.T) {
	const cue = "请测试员按一下硬件配对键"
	for _, tc := range []struct {
		name, reason, action, rule, local, want string
		denied                                  int
		requests                                int
	}{
		{name: "verbatim cue", reason: cue, want: "passed", requests: 1},
		{name: "full stop", reason: cue + "。", want: "passed", requests: 1},
		{name: "operator evidence only", reason: "证据不足，没有可执行动作。", want: "inconclusive"},
		{name: "no action", reason: "没有可执行动作。", want: "inconclusive"},
		{name: "no onsite action", reason: "当前没有可执行的现场动作。", want: "inconclusive"},
		{name: "explicit rule prohibits pressing", reason: cue, rule: "本轮禁止按下配对键。", want: "inconclusive"},
		{name: "unrelated read-only step", reason: cue, action: "invoice", want: "inconclusive"},
		{name: "write step", reason: cue, action: "tap", want: "inconclusive"},
		{name: "wrong expected value", reason: "证据不足。", local: "wrong value", want: "failed"},
		{name: "ordinary report", reason: "已读到页面，未找到预期控件。", want: "failed"},
		{name: "negation", reason: "不需要按配对键。", want: "failed"},
		{name: "extra action", reason: cue + "，再解绑设备。", want: "failed"},
		{name: "quoted suggestion", reason: "之前建议「" + cue + "」。", want: "failed"},
		{name: "screen changed", reason: cue, local: "changed screen", want: "inconclusive"},
		{name: "original assertion now satisfied", reason: cue, local: "visible", want: "passed"},
		{name: "lease conflict is resumable", reason: cue, denied: 409, requests: 1},
		{name: "suggestion no longer authorized", reason: cue, denied: 412, want: "inconclusive", requests: 1},
		{name: "old cloud lacks pairing requests", reason: cue, denied: 400, want: "inconclusive", requests: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "")
			expected := "03 号硬件已连接"
			check := step("pair-status", "assertText")
			if tc.action == "invoice" {
				check, expected = step("invoice", "assertText"), "已付款"
			} else if tc.action == "tap" {
				check.Action = tc.action
			}
			if tc.rule != "" {
				j.Assignment.Job.BusinessContext = &protocol.BusinessContext{Goal: "核实已配对硬件", Rules: []protocol.BusinessRule{{Source: "本条用例", Text: tc.rule}}}
			}
			if check.Action == "assertText" {
				check.ExpectedText = &expected
			}
			check.TimeoutMs = 12
			j.Assignment.Job.Steps = []protocol.Step{check}
			j.Assignment.Job.Recovery.MaxAttempts = 1
			j.Assignment.Job.HumanWaitMs = 5000
			asked, opened := 0, 0
			e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
				asked++
				switch tc.local {
				case "wrong value":
					phone.state[check.ID] = "04 号硬件已连接"
				case "changed screen":
					phone.screenshot = func() ([]byte, error) { return recoveryTestFrame(t, color.White, color.White), nil }
				case "visible":
					phone.state[check.ID] = expected
				}
				return protocol.VisionAssessment{Decision: "report", Reason: tc.reason}, nil
			}, Handoff: func(_ context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
				if j.HandoffChallenge != "pairing-button" || stepID != check.ID {
					t.Fatalf("unexpected challenge %q for %q", j.HandoffChallenge, stepID)
				}
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					opened++
					if opened > 1 {
						t.Fatalf("unexpected extra open")
					}
					if tc.denied != 0 {
						return protocol.Handoff{}, 0, &cloud.StatusError{Status: tc.denied}
					}
					phone.state[check.ID] = expected
					h.Reply = &protocol.HandoffReply{Decision: "recheck"}
				}
				return h, now, nil
			}}
			result, err := e.Execute(t.Context(), phone, &j)
			if tc.denied == 409 {
				if result != nil || !errors.Is(err, ErrDeviceDisconnected) || opened != 1 {
					t.Fatalf("lease conflict lost: result=%+v err=%v opened=%d", result, err, opened)
				}
				return
			}
			if result == nil || err != nil || result.Verdict != tc.want || opened != tc.requests || asked != 1 || len(phone.taps) != 0 {
				t.Fatalf("result=%+v err=%v vision=%d openAttempts=%d taps=%v", result, err, asked, opened, phone.taps)
			}
		})
	}
}
