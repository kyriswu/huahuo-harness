package runner

import (
	"context"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestReadOnlyStepRejectsCoveredEvidenceDuringObservation(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		for _, scenario := range []string{"underlying-match", "underlying-absent", "appears-during-vision-report", "expected-modal"} {
			t.Run(platform+"/"+scenario, func(t *testing.T) {
				check := step("result", "assertText")
				text := "语音已发送"
				if scenario == "expected-modal" {
					text = "请开通会员"
				}
				check.ExpectedText, check.TimeoutMs = &text, 12
				j := journal(check)
				j.Assignment.Job.Platform = platform
				j.Assignment.Job.Recovery.MaxAttempts = 2
				phone := &recoverySession{foreground: fixtureApp, simulatedSession: simulatedSession{state: map[string]string{}},
					screenshot: func() ([]byte, error) { return fixturePNG(t), nil }}
				if scenario == "underlying-match" || scenario == "expected-modal" {
					phone.state["result"] = text
				}
				afterModel := false
				phone.readAlert = func() *Alert {
					visible := len(phone.finds) > 0
					if scenario == "appears-during-vision-report" {
						visible = afterModel
					}
					if !visible {
						return nil
					}
					return &Alert{Text: "请开通会员", Buttons: []string{"关闭"}}
				}
				e := Executor{Store: recoveryStore(t)}
				if scenario == "appears-during-vision-report" {
					e.Vision = func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
						phone.state["result"] = text
						afterModel = true
						return protocol.VisionAssessment{Decision: "report"}, nil
					}
				}
				result, err := e.Execute(context.Background(), phone, &j)
				want, checkpoint := "blocked", 0
				if scenario == "expected-modal" {
					want, checkpoint = "passed", 1
				}
				if err != nil || result == nil || result.Verdict != want || j.Checkpoint != checkpoint || phone.clicks != 0 ||
					len(phone.taps) != 0 || (want == "blocked" && !strings.Contains(result.Message, "会员")) {
					t.Fatalf("expected %s at %d; result=%+v err=%v checkpoint=%d clicks=%d", want, checkpoint, result, err, j.Checkpoint, phone.clicks)
				}
			})
		}
	}
}

func TestIncidentalOverlayAppearingDuringReadRecoversBeforeNextCaseStep(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		t.Run(platform, func(t *testing.T) {
			check := step("title", "assertVisible")
			j := journal(check, step("next", "assertVisible"))
			j.Assignment.Job.Platform = platform
			j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 2, Alerts: []protocol.Alert{{StepID: check.ID, TextIncludes: "活动提醒", ButtonLabel: "关闭"}}}
			phone := &recoverySession{foreground: fixtureApp, simulatedSession: simulatedSession{state: map[string]string{"title": "首页", "next": "我的录音"}}}
			phone.readAlert = func() *Alert {
				if phone.clicks == 0 && len(phone.finds) > 0 {
					return &Alert{Text: "活动提醒", Buttons: []string{"关闭"}}
				}
				return nil
			}
			handoffs := 0
			e := Executor{Store: recoveryStore(t), Handoff: func(context.Context, string, string) (protocol.Handoff, int64, error) {
				handoffs++
				return protocol.Handoff{}, 0, errInterrupted
			}}
			result, err := e.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 2 || phone.clicks != 1 || len(phone.taps) != 0 || handoffs != 0 {
				t.Fatalf("result=%+v err=%v checkpoint=%d incidental clicks=%d taps=%v handoffs=%d", result, err, j.Checkpoint, phone.clicks, phone.taps, handoffs)
			}
		})
	}
}
