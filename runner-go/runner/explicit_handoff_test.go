package runner

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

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
		got, err := e.explicitHandoffObserved(t.Context(), p, &j, step, report)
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

type pasteHandoffPhone struct {
	explicitHandoffPhone
	denials int
}

func (p *pasteHandoffPhone) DeclinePaste(_ context.Context, app, text, label string) (bool, error) {
	if app != fixtureApp || p.alert == nil || p.alert.Text != text || protocol.PasteDenial(text, p.alert.Buttons) != label {
		return false, nil
	}
	p.denials++
	p.alert = nil
	return true, nil
}

func TestHandoffPasteDecisionAndOriginalCheckpoint(t *testing.T) {
	for _, tc := range []struct {
		name, choice string
		matches      bool
		wantDenials  int
	}{
		{"unspecified clipboard decision", "", false, 0},
		{"allow never inferred", "允许粘贴", false, 0},
		{"denial declared by this step", "不允许粘贴", false, 1},
		{"modal is the expected result", "不允许粘贴", true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			step := step("after-login", "handoff")
			step.WaitMs = 60000
			j := journal(step)
			j.Assignment.Job.Recovery.MaxAttempts = 2
			if tc.choice != "" {
				j.Assignment.Job.Recovery.Alerts = []protocol.Alert{{StepID: step.ID, TextIncludes: "粘贴", ButtonLabel: tc.choice}}
			}
			target := &pasteHandoffPhone{}
			target.foreground = fixtureApp
			target.state = map[string]string{}
			alert := &Alert{Text: "“演示应用”想从“私有设备名称”粘贴", Buttons: []string{"允许粘贴", "不允许粘贴"}, ContainsTarget: func(context.Context, protocol.Locator, *string) (bool, error) { return tc.matches, nil }}
			target.alert = alert
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				receipt, now := challengeReceipt(&j, mode)
				return receipt, now, nil
			}}
			h, _ := challengeReceipt(&j, "open")
			j.HandoffID, j.HandoffUntil = h.RequestID, time.Now().Add(time.Minute).UnixMilli()
			report := e.explicitHandoffReporter(&j, step.ID)
			read := func(want bool) {
				t.Helper()
				got, err := e.explicitHandoffObserved(t.Context(), target, &j, step, report)
				if err != nil || got != want {
					t.Fatal(got, err)
				}
			}
			read(tc.matches)
			if target.denials != tc.wantDenials || target.clicks != 0 {
				t.Fatal("unexpected action", target.denials, target.clicks)
			}
			if tc.matches {
				return
			}
			// If the device repeats the prompt after a lost reply or restart, ask once.
			target.alert = alert
			report = e.explicitHandoffReporter(&j, step.ID)
			read(false)
			read(false)
			read(false)
			if explicitHandoffOverlay(j.Events, step.ID) != overlayPaste || target.denials != tc.wantDenials {
				t.Fatal(j.Events, target.denials)
			}
			target.alert = nil
			read(false)
			target.state[step.ID] = "visible"
			read(true)
			var notes, denialReceipts int
			for _, event := range j.Events {
				if event.Message == "已点按「不允许粘贴」，正在重新核对原目标。" {
					denialReceipts++
				}
				if event.Message == overlayPaste {
					notes++
				}
				if strings.Contains(event.Message, "私有设备名称") {
					t.Fatal("private device identifier leaked")
				}
			}
			if notes != 1 || denialReceipts != tc.wantDenials || j.Checkpoint != 0 || j.HandoffID != h.RequestID {
				t.Fatal(j.Events, j.Checkpoint)
			}
		})
	}
}
func TestHandoffDefersIncidentalUpdateWithoutPrewrittenRuleAcrossPlatforms(t *testing.T) {
	for _, platform := range []string{protocol.IOS, protocol.Android} {
		t.Run(platform, func(t *testing.T) {
			step := step("open-history", "handoff")
			step.WaitMs = 60000
			j := journal(step)
			j.Assignment.Job.Platform = platform
			j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 2}
			p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
			p.state = map[string]string{}
			p.alert = &Alert{Text: "发现新版本", Buttons: []string{"立即更新", "稍后"}, ContainsTarget: func(context.Context, protocol.Locator, *string) (bool, error) { return false, nil }}
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				receipt, now := challengeReceipt(&j, mode)
				return receipt, now, nil
			}}
			receipt, _ := challengeReceipt(&j, "open")
			j.HandoffID, j.HandoffUntil = receipt.RequestID, time.Now().Add(time.Minute).UnixMilli()
			got, err := e.explicitHandoffObserved(t.Context(), p, &j, step, e.explicitHandoffReporter(&j, step.ID))
			if err != nil || got || p.clicks != 1 || j.Checkpoint != 0 {
				t.Fatal(got, err, p.clicks, j.Checkpoint)
			}
		})
	}
}
func TestSystemPermissionHintExposesOnlyPermissionAndKnownChoices(t *testing.T) {
	a := Alert{Kind: "permission", Text: "是否允许私人账户访问麦克风？", Buttons: []string{"使用应用时允许", "仅此一次", "不允许"}}
	if got := a.overlayHint(); got != "手机正在请求麦克风权限，可选「不允许」、「仅此一次」、「使用期间允许」。请按用例在手机上选择。" {
		t.Fatal(got)
	}
	a.Buttons = []string{"private account / private message"}
	if got := a.overlayHint(); got != "手机正在请求麦克风权限。请在手机上核对选项并按用例选择。" {
		t.Fatal(got)
	}
}

func TestOptionalDeferralPreservesCaseAndAmbiguousChoices(t *testing.T) {
	step := step("history", "assertVisible")
	for _, tc := range []struct {
		title, goal string
		buttons     []string
		want        string
	}{
		{"发现新版本", "检查录音历史", []string{"更新", "稍后"}, "稍后"},
		{"发现新版本", "验证版本升级提示", []string{"更新", "稍后"}, ""},
		{"发现新版本", "", []string{"更新", "不再提示"}, ""},
		{"发现新版本", "", []string{"更新", "稍后", "以后再说"}, ""},
		{"更新应用将删除所有数据", "", []string{"更新", "稍后"}, ""},
		{"允许应用读取位置？", "", []string{"允许", "稍后"}, ""},
	} {
		j := journal(step)
		j.Assignment.Job.BusinessContext = &protocol.BusinessContext{Goal: tc.goal}
		r := stepRecovery{journal: &j, step: step}
		alert := &Alert{Text: tc.title, Buttons: tc.buttons}
		if got := r.optionalDeferral(alert); got != tc.want {
			t.Fatal(tc, got)
		}
	}
}
