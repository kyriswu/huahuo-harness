package runner

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"slices"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type recoverySession struct {
	simulatedSession
	foreground  string
	alert       *Alert
	readAlert   func() *Alert
	reopened    bool
	clicks      int
	beforeClick func(string, string) error
	screenshot  func() ([]byte, error)
}

func (s *recoverySession) Foreground(context.Context) (string, error) { return s.foreground, nil }
func (s *recoverySession) CurrentAlert(context.Context) (*Alert, error) {
	if s.readAlert != nil {
		return s.readAlert(), nil
	}
	return s.alert, nil
}
func (s *recoverySession) PressAlertButton(_ context.Context, label, text string) error {
	s.clicks++
	if s.beforeClick != nil {
		if err := s.beforeClick(label, text); err != nil {
			return err
		}
	}
	s.alert = nil
	return nil
}
func (s *recoverySession) Reactivate(context.Context) (*AppReactivation, error) {
	s.reopened, s.foreground = true, fixtureApp
	return nil, nil
}
func (s *recoverySession) Screenshot(context.Context) ([]byte, error) {
	return s.screenshot()
}

func fixturePNG(t *testing.T) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := png.Encode(&out, image.NewRGBA(image.Rect(0, 0, 5, 5))); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func recoveryStore(t *testing.T) *JournalStore {
	t.Helper()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func TestCloudWaitRechecksTheSameAssertion(t *testing.T) {
	for _, expectedResult := range []string{"passed", "failed"} {
		t.Run(expectedResult, func(t *testing.T) {
			store := recoveryStore(t)
			target := step("title", "assertText")
			expected := "Login"
			target.TimeoutMs, target.ExpectedText = 30, &expected
			j := journal(target)
			j.Assignment.Job.Recovery.MaxAttempts = 1
			phone := &recoverySession{
				simulatedSession: simulatedSession{state: map[string]string{}},
				foreground:       fixtureApp,
				screenshot:       func() ([]byte, error) { return fixturePNG(t), nil },
			}
			requests := 0
			execute := Executor{Store: store, Vision: func(_ context.Context, input protocol.VisionRequest) (protocol.VisionAssessment, error) {
				requests++
				if input.StepID != "title" || input.Kind != "missing-target" ||
					!bytes.Equal(input.Screenshot, fixturePNG(t)) {
					t.Fatalf("wrong screenshot request: %+v", input)
				}
				current, err := store.Load()
				if err != nil || len(current) != 1 || !current[0].VisionRequested {
					t.Fatalf("vision call had no saved record: %+v %v", current, err)
				}
				phone.state["title"] = "a different assertion"
				if expectedResult == "passed" {
					phone.state["title"] = expected
				}
				return protocol.VisionAssessment{Decision: "wait", Reason: "Animation just ended"}, nil
			}}
			result, err := execute.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != expectedResult || requests != 1 || phone.clicks != 0 {
				t.Fatalf("result=%+v err=%v requests=%d clicks=%d", result, err, requests, phone.clicks)
			}
		})
	}
}

func TestCloudCannotActOnChangedOrUnapprovedAlert(t *testing.T) {
	for _, label := range []string{"Accept", "Close"} {
		t.Run(label, func(t *testing.T) {
			j := journal(step("title", "assertVisible"))
			j.Assignment.Job.Recovery.MaxAttempts = 1
			phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Text: "Optional notice", Buttons: []string{"Close", "Accept"}},
				screenshot: func() ([]byte, error) { return fixturePNG(t), nil }}
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, input protocol.VisionRequest) (protocol.VisionAssessment, error) {
				if input.Kind != "unexpected-alert" || input.AlertText != "Optional notice" {
					t.Fatalf("wrong alert evidence: %+v", input)
				}
				if label == "Close" {
					phone.alert = &Alert{Text: "Another prompt", Buttons: []string{"Close"}}
				}
				return protocol.VisionAssessment{Decision: "dismiss", ButtonLabel: label}, nil
			}}
			result, err := e.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != "blocked" || phone.clicks != 0 {
				t.Fatalf("result=%+v err=%v clicks=%d", result, err, phone.clicks)
			}
		})
	}
}

func TestAlertIntentIsDurableAndReactivationRechecksTarget(t *testing.T) {
	store := recoveryStore(t)
	j := journal(step("title", "assertVisible"))
	j.Assignment.Job.Recovery = protocol.Recovery{
		MaxAttempts: 2, Reactivate: true,
		Alerts: []protocol.Alert{{StepID: "title", TextIncludes: "Expected notice", ButtonLabel: "Close"}},
	}
	phone := &recoverySession{
		simulatedSession: simulatedSession{state: map[string]string{"title": "Login"}},
		foreground:       fixtureApp, alert: &Alert{Text: "Expected notice", Buttons: []string{"Close"}},
	}
	phone.beforeClick = func(label, text string) error {
		saved, err := store.Load()
		if err != nil || len(saved) != 1 || !saved[0].PendingAlert || saved[0].PendingStep != "title" ||
			label != "Close" || text != "Expected notice" {
			t.Fatalf("dialog action without receipt: %+v %v", saved, err)
		}
		phone.foreground = "com.example.launcher"
		return nil
	}
	result, err := (Executor{Store: store}).Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || !phone.reopened || phone.clicks != 1 ||
		j.Checkpoint != 1 || j.PendingAlert || j.RecoveryAttempts != 0 {
		t.Fatalf("result=%+v err=%v journal=%+v", result, err, j)
	}
}

func TestUncertainDialogActionNeverRepeatsAfterRestart(t *testing.T) {
	j := journal(step("title", "assertVisible"))
	j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1,
		Alerts: []protocol.Alert{{StepID: "title", TextIncludes: "System notice", ButtonLabel: "Close"}},
	}
	store := recoveryStore(t)
	phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Text: "System notice", Buttons: []string{"Close"}},
		beforeClick: func(string, string) error { return errors.New("connection closed") },
	}
	e := Executor{Store: store}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "needs-review" {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatalf("load journal: %+v %v", saved, err)
	}
	result, err = e.Execute(context.Background(), phone, &saved[0])
	if err != nil || result == nil || result.Verdict != "needs-review" || phone.clicks != 1 {
		t.Fatalf("after restart result=%+v err=%v clicks=%d", result, err, phone.clicks)
	}
}

func TestScreenshotIsDiscardedWhenAppSwitchesDuringCapture(t *testing.T) {
	phone := &recoverySession{foreground: fixtureApp}
	phone.screenshot = func() ([]byte, error) {
		phone.foreground = "com.example.other"
		return fixturePNG(t), nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	raw, err := scopedScreenshot(ctx, phone, fixtureApp)
	if len(raw) != 0 || !errors.Is(err, ErrAppNotForeground) {
		t.Fatalf("foreign screenshot = %d bytes, %v", len(raw), err)
	}
}

func TestInterruptedTapUsesFreshExpectedScreenWithoutTappingAgain(t *testing.T) {
	store := recoveryStore(t)
	tap := step("submit", "tap")
	after := protocol.Locator{Using: "id", Value: "success"}
	tap.After = &after
	j := journal(tap, step("follow-up", "assertVisible"))
	phone := &simulatedSession{state: map[string]string{"submit": "Submit", "follow-up": "Details"}}
	phone.tap = func(context.Context, string) error {
		saved, err := store.Load()
		if err != nil || len(saved) != 1 || !saved[0].PendingTapProof {
			t.Fatalf("action proof intent missing: %+v %v", saved, err)
		}
		phone.state["success"] = "Submitted"
		return ErrDeviceDisconnected
	}
	e := Executor{Store: store}
	result, err := e.Execute(context.Background(), phone, &j)
	if result != nil || !errors.Is(err, ErrDeviceDisconnected) {
		t.Fatalf("disconnected result=%+v err=%v", result, err)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatalf("load journal: %+v %v", saved, err)
	}
	result, err = e.Execute(context.Background(), phone, &saved[0])
	if err != nil || result == nil || result.Verdict != "passed" || len(phone.taps) != 1 || saved[0].Checkpoint != 2 {
		t.Fatalf("recovery result=%+v err=%v taps=%v journal=%+v", result, err, phone.taps, saved[0])
	}
}

func TestMembershipOfferPreservesEvidenceAndChecksOnlyOriginalAssertion(t *testing.T) {
	for _, tc := range []struct{ id, expected, verdict string }{
		{"paywall", "请开通会员", "passed"},
		{"voice-delivery", "语音已发送", "blocked"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			original := step(tc.id, "assertText")
			original.ExpectedText = &tc.expected
			j := journal(original)
			j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1, Alerts: []protocol.Alert{{StepID: tc.id, TextIncludes: "开通会员", ButtonLabel: "关闭"}}}
			phone := &recoverySession{
				foreground: fixtureApp, alert: &Alert{Text: "会员权益\n请开通会员", Buttons: []string{"立即开通", "关闭"}},
				simulatedSession: simulatedSession{state: map[string]string{"paywall": "请开通会员", "voice-delivery": "语音已发送"}},
			}
			e := Executor{Store: recoveryStore(t)}
			if tc.verdict == "blocked" {
				r := stepRecovery{executor: e, journal: &j, step: original, session: phone}
				_, err := r.find(context.Background(), time.Second, original.ExpectedText, false)
				var challenge *HumanChallenge
				if !errors.As(err, &challenge) || challenge.Kind != "membership" {
					t.Fatalf("expected entitlement review, got %v", err)
				}
			}
			result, err := e.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != tc.verdict || phone.alert == nil || phone.clicks != 0 {
				t.Fatalf("result=%+v err=%v clicks=%d", result, err, phone.clicks)
			}
		})
	}
}

func TestExplicitPermissionRecoveryIsAnOperatorDecision(t *testing.T) {
	j := journal(step("camera", "assertVisible"))
	j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1, Alerts: []protocol.Alert{{StepID: "camera", TextIncludes: "camera access", ButtonLabel: "Allow once"}}}
	phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Text: "Allow Huahuo camera access?", Buttons: []string{"Allow once", "Deny"}}}
	r := stepRecovery{executor: Executor{Store: recoveryStore(t)}, journal: &j, step: j.Assignment.Job.Steps[0], session: phone}
	_, err := r.find(context.Background(), time.Second, nil, false)
	var challenge *HumanChallenge
	if !errors.As(err, &challenge) || challenge.Kind != "permission" || phone.clicks != 0 || phone.alert == nil {
		t.Fatalf("err=%v clicks=%d", err, phone.clicks)
	}
}

func TestTransientModalAndUserDetourReturnToCaseWithoutHandoff(t *testing.T) {
	for _, platform := range []string{protocol.IOS, protocol.Android} {
		t.Run(platform, func(t *testing.T) {
			phone, j := newNavigationTest(t, platform, "录音列表")
			final := step("record-time", "assertText")
			duration := "01:08"
			final.ExpectedText = &duration
			j.Assignment.Job.Steps = append(j.Assignment.Job.Steps, final)
			j.Assignment.Job.Recovery.Reactivate = true
			phone.foreground = "com.example.launcher"
			notice := &Alert{Text: "正在加载…", Buttons: []string{"关闭"}}
			readsAfterUnavailable := 0
			unavailable := false
			phone.readAlert = func() *Alert {
				if !phone.reopened {
					return nil
				}
				if unavailable {
					readsAfterUnavailable++
					if readsAfterUnavailable >= 2 {
						return nil
					}
				}
				return notice
			}
			phone.tap = func(_ context.Context, ref string) error {
				if ref != "nav" {
					t.Fatalf("unexpected tap: %s", ref)
				}
				phone.state["record-list"] = "我的录音"
				phone.state["record-time"] = duration
				return nil
			}
			var handoffs int
			var calls []string
			ex := Executor{Store: recoveryStore(t), Handoff: func(context.Context, string, string) (protocol.Handoff, int64, error) {
				handoffs++
				return protocol.Handoff{}, 0, errors.New("unexpected human handoff")
			}, Vision: func(_ context.Context, req protocol.VisionRequest) (protocol.VisionAssessment, error) {
				calls = append(calls, req.Kind)
				switch req.Kind {
				case "unexpected-alert":
					unavailable = true
					return protocol.VisionAssessment{}, errors.New("model temporarily unavailable")
				case "missing-target":
					return protocol.VisionAssessment{Decision: "navigate", TargetText: "录音列表"}, nil
				}
				t.Fatal(req)
				return protocol.VisionAssessment{}, nil
			}}
			result, err := ex.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != "passed" || handoffs != 0 || j.Checkpoint != 2 ||
				!phone.reopened || readsAfterUnavailable < 2 || !slices.Equal(calls, []string{"unexpected-alert", "missing-target"}) || phone.clicks != 0 || len(phone.taps) != 1 {
				t.Fatalf("result=%+v err=%v checkpoint=%d reopened=%v rereads=%d model=%v handoffs=%d taps=%v", result, err, j.Checkpoint, phone.reopened, readsAfterUnavailable, calls, handoffs, phone.taps)
			}
		})
	}
}
