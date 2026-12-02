package runner

import (
	"context"
	"errors"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestHumanPermissionRequiresChoiceEvidenceAfterReconnect(t *testing.T) {
	for _, tc := range []struct {
		name, receipt string
		exclusive     bool
		want          string
	}{
		{"generic completion", "权限请求已处理", false, "inconclusive"},
		{"actual deny", "camera_denied", false, "passed"},
		{"wrong branch", "camera_granted", false, "inconclusive"},
		{"explicit product result", "无法打开预览", true, "passed"},
		{"wrong branch even if marked exclusive", "camera_granted", true, "inconclusive"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tap := step("camera", "tap")
			tap.Permission = &protocol.CasePermission{Kind: "camera", Choice: "deny", RequirePrompt: true, AfterProvesChoice: tc.exclusive}
			tap.After = &protocol.Locator{Using: "id", Value: "feedback"}
			j := journal(tap, step("feedback", "assertVisible"))
			phone := &surfacePhone{}
			phone.foreground = fixtureApp
			phone.state = map[string]string{"camera": "请求相机"}
			phone.tap = func(context.Context, string) error {
				phone.prompt = "Allow Fixture to use the camera?"
				phone.options = []string{"Allow", "Don't Allow"}
				return ErrDeviceDisconnected
			}
			e := Executor{Store: recoveryStore(t)}
			result, err := e.Execute(t.Context(), phone, &j)
			if result != nil || !errors.Is(err, ErrDeviceDisconnected) {
				t.Fatalf("before resume: %+v %v", result, err)
			}
			if err := (Service{Store: e.Store}).checkpointRestored(&j, true); err != nil {
				t.Fatal(err)
			}
			e.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					phone.prompt = ""
					phone.state["feedback"] = tc.receipt
				}
				return h, now, nil
			}
			result, err = e.Execute(t.Context(), phone, &j)
			if err != nil || result == nil || result.Verdict != tc.want || len(phone.taps) != 1 || phone.picked != "" {
				t.Fatalf("result=%+v err=%v business clicks=%v permission click=%q", result, err, phone.taps, phone.picked)
			}
		})
	}
}

func TestMissingPermissionPromptAllowsCorrectionInOriginalHandoff(t *testing.T) {
	for _, initial := range []string{"camera_denied", ""} {
		t.Run("initial="+initial, func(t *testing.T) {
			checkMissingPermissionPrompt(t, initial)
		})
	}
}

func checkMissingPermissionPrompt(t *testing.T, initial string) {
	tap := step("camera", "tap")
	tap.Permission = &protocol.CasePermission{Kind: "camera", Choice: "allow"}
	tap.After = &protocol.Locator{Using: "id", Value: "state"}
	j := journal(tap, step("continued", "assertVisible"))
	phone := &surfacePhone{}
	phone.foreground = fixtureApp
	phone.state = map[string]string{"camera": "打开", "continued": "后续步骤"}
	if initial != "" {
		phone.state["state"] = initial
	}
	calls := 0
	var request string
	e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		if request != "" && h.RequestID != request {
			t.Fatal("new request")
		}
		request = h.RequestID
		if mode == "open" {
			calls++
			if calls == 3 {
				phone.state["state"] = "camera_granted"
			}
		}
		return h, now, nil
	}}
	r, err := e.Execute(t.Context(), phone, &j)
	if err != nil || r == nil || r.Verdict != "passed" || calls != 3 || len(phone.taps) != 1 || phone.picked != "" || j.Checkpoint != 2 {
		t.Fatalf("r=%+v err=%v open=%d checkpoint=%d clicks=%v", r, err, calls, j.Checkpoint, phone.taps)
	}
}

type settlingPermission struct {
	surfacePhone
	reads int
}

func (p *settlingPermission) Find(ctx context.Context, target protocol.Locator) ([]Element, error) {
	if target.Value == "decision" {
		p.reads++
		if p.reads == 2 {
			p.state["decision"] = "camera_denied"
		}
	}
	return p.surfacePhone.Find(ctx, target)
}

func TestPermissionReceiptCanSettleAfterGenericCompletion(t *testing.T) {
	tap := step("camera", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "decision"}
	tap.Permission = &protocol.CasePermission{Kind: "camera", Choice: "deny", RequirePrompt: true}
	j := journal(tap)
	j.PendingStep, j.PendingTapProof, j.SystemChoice = tap.ID, true, "observed"
	phone := &settlingPermission{}
	phone.foreground = fixtureApp
	phone.state = map[string]string{"decision": "已处理"}
	r, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), phone, &j)
	if err != nil || r == nil || r.Verdict != "passed" || phone.reads < 2 || len(phone.taps) != 0 {
		t.Fatalf("result=%+v reads=%d taps=%v err=%v", r, phone.reads, phone.taps, err)
	}
}
