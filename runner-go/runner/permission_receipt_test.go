package runner

import (
	"context"
	"testing"
	"testing/synctest"

	"huahuo.dev/harness/runner/protocol"
)

type changingPermissionStatus struct {
	surfacePhone
	after []string
	pos   int
}

func (p *changingPermissionStatus) Find(ctx context.Context, loc protocol.Locator) ([]Element, error) {
	if loc.Value == "status" && p.picked != "" && p.pos < len(p.after) {
		p.state["status"] = p.after[p.pos]
		p.pos++
	}
	return p.surfacePhone.Find(ctx, loc)
}

func TestPermissionVerifiesChangingStatusAfterSystemChoice(t *testing.T) {
	for _, tc := range []struct {
		name    string
		prompt  bool
		choice  string
		states  []string
		verdict string
	}{
		{"opposite then neutral", true, "deny", []string{"camera_granted", "权限请求已处理"}, "inconclusive"},
		{"opposite then nonspecific business marker", true, "deny", []string{"camera_granted", "返回首页"}, "inconclusive"},
		{"opposite then correct", true, "deny", []string{"camera_granted", "camera_denied"}, "passed"},
		{"acknowledged but neutral", true, "deny", []string{"权限请求已处理"}, "inconclusive"},
		{"no prompt and neutral", false, "allow", []string{"权限请求已处理"}, "inconclusive"},
		{"no prompt and punctuated completion", false, "allow", []string{" 权限请求已处理。 "}, "inconclusive"},
		{"deny acknowledged without branch evidence", true, "deny", []string{"返回首页"}, "inconclusive"},
		{"deny acknowledged with branch evidence", true, "deny", []string{"相机已拒绝。"}, "passed"},
		{"no prompt and business result", false, "allow", []string{"可拍摄预览"}, "passed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			action := step("open", "tap")
			action.Permission = &protocol.CasePermission{Kind: "camera", Choice: tc.choice}
			action.After = &protocol.Locator{Using: "id", Value: "status"}
			j := journal(action, step("status", "assertVisible"))
			p := &changingPermissionStatus{after: tc.states}
			p.foreground = fixtureApp
			p.state = map[string]string{"open": "Open"}
			p.tap = func(context.Context, string) error {
				if tc.prompt {
					p.prompt = "Allow Fixture to use the camera?"
					p.options = []string{"Don't Allow", "Allow"}
				} else {
					p.state["status"] = tc.states[0]
				}
				return nil
			}
			r, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
			if err != nil || r == nil || r.Verdict != tc.verdict || len(p.taps) != 1 || (p.picked != "") != tc.prompt {
				t.Fatalf("result=%+v err=%v clicks=%v selected=%q", r, err, p.taps, p.picked)
			}
		})
	}
}

func TestNeutralCompletionUsesSpecificEvidenceIfAvailable(t *testing.T) {
	for _, tc := range []struct {
		id, text string
		neutral  bool
	}{
		{"app:id/request_finished", "", true},
		{"feedback", "已处理", true},
		{"camera_denied", "权限请求已处理", false},
		{"request_finished", "camera_denied", false},
		{"status", "录音已完成", false},
	} {
		tap := step("request", "tap")
		tap.Permission = &protocol.CasePermission{Kind: "camera", Choice: "deny"}
		tap.After = &protocol.Locator{Using: "id", Value: tc.id}
		if got := onlyPermissionCompletion(tap, &Element{Text: tc.text}); got != tc.neutral {
			t.Errorf("id=%q text=%q neutral=%t", tc.id, tc.text, got)
		}
	}
}

func TestNativeDenialAndAuthoredBusinessEffect(t *testing.T) {
	// These are the exact postcondition selectors compileCase emits for a
	// text-based assertion. Older structured cases can use a status ID and
	// an explicit following assertText instead.
	const effect = "录音不可用"
	for _, tc := range []struct {
		name, platform, receipt, verdict string
		loc                              protocol.Locator
		explicitText                     bool
	}{
		{"Android planner", protocol.Android, effect, "passed", protocol.Locator{Using: "-android uiautomator", Value: `new UiSelector().text("录音不可用");new UiSelector().description("录音不可用")`}, false},
		{"iOS planner", protocol.IOS, effect, "passed", protocol.Locator{Using: "xpath", Value: `//*[@label='录音不可用' or @name='录音不可用' or @value='录音不可用']`}, false},
		{"structured assertText", protocol.Android, effect, "passed", protocol.Locator{Using: "id", Value: "status"}, true},
		{"incidental status", protocol.Android, effect, "inconclusive", protocol.Locator{Using: "id", Value: "status"}, false},
		{"punctuated generic assertText", protocol.Android, "权限请求已处理。", "inconclusive", protocol.Locator{Using: "id", Value: "status"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				action, check := step("record", "tap"), step("result", "assertVisible")
				action.Permission = &protocol.CasePermission{Kind: "microphone", Choice: "deny"}
				action.After, check.Target = &tc.loc, tc.loc
				if tc.explicitText {
					check.Action, check.ExpectedText = "assertText", &tc.receipt
				}
				j := journal(action, check)
				j.Assignment.Job.Platform = tc.platform
				p := &surfacePhone{}
				p.foreground = fixtureApp
				p.state = map[string]string{"record": "开始录音"}
				p.tap = func(context.Context, string) error {
					p.prompt, p.options = "是否允许使用麦克风？", []string{"不允许", "允许"}
					p.state[tc.loc.Value] = tc.receipt
					return nil
				}
				result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
				if err != nil || result == nil || result.Verdict != tc.verdict || p.picked != "不允许" || len(p.taps) != 1 {
					t.Fatalf("result=%+v err=%v system choice=%q taps=%v", result, err, p.picked, p.taps)
				}
			})
		})
	}
}

func TestDeclaredBusinessTextAloneCannotProveUncertainDenial(t *testing.T) {
	action, check := step("record", "tap"), step("status", "assertText")
	text := "录音不可用"
	check.ExpectedText, action.After = &text, &check.Target
	action.Permission = &protocol.CasePermission{Kind: "microphone", Choice: "deny"}
	for _, tc := range []struct {
		choice, challenge string
		readOnly          bool
	}{
		{"", "", false}, {"observed", "permission", false}, {"sent", "", false}, {"acknowledged", "", true},
	} {
		j := journal(action, check)
		j.SystemChoice, j.HandoffChallenge, j.SystemChoiceReadOnly = tc.choice, tc.challenge, tc.readOnly
		e := &Element{Text: text, Visible: true}
		if !permissionOutcomeRequired(&j, action, e) || permissionOutcomeProved(action, e) {
			t.Fatalf("accepted business text alone after %+v", tc)
		}
	}
}

func TestContraryReceiptOutweighsLaterBusinessText(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		action, check := step("record", "tap"), step("status", "assertText")
		text := "录音不可用"
		check.ExpectedText, action.After = &text, &check.Target
		action.Permission = &protocol.CasePermission{Kind: "microphone", Choice: "deny"}
		j := journal(action, check)
		p := &changingPermissionStatus{after: []string{"microphone_granted", text}}
		p.foreground = fixtureApp
		p.state = map[string]string{"record": "开始录音"}
		p.tap = func(context.Context, string) error {
			p.prompt, p.options = "是否允许使用麦克风？", []string{"不允许", "允许"}
			return nil
		}
		result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
		if err != nil || result == nil || result.Verdict != "inconclusive" || p.picked != "不允许" || len(p.taps) != 1 {
			t.Fatalf("result=%+v err=%v system choice=%q taps=%v", result, err, p.picked, p.taps)
		}
	})
}
