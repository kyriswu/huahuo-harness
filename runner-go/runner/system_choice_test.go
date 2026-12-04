package runner

import (
	"context"
	"errors"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type surfacePhone struct {
	recoverySession
	prompt        string
	options       []string
	picked        string
	pickerVisible bool
	matches       int
	images        int
	disconnected  bool
}

func (s *surfacePhone) PermissionDialog(context.Context, string, string) (string, []string, error) {
	return s.prompt, s.options, nil
}
func (s *surfacePhone) PermissionScreenshot(context.Context, string, string) ([]byte, error) {
	s.images++
	return []byte("fixture"), nil
}
func (s *surfacePhone) ChoosePermission(ctx context.Context, app, text, label, accuracy string) error {
	if text != s.prompt || app != fixtureApp || s.picked != "" {
		return errors.New("wrong or repeated choice")
	}
	s.picked = label
	s.prompt = ""
	s.state["outcome"] = "ready"
	if s.disconnected {
		return ErrDeviceDisconnected
	}
	return nil
}
func (s *surfacePhone) PickerItems(context.Context, string, string, string) (bool, int, error) {
	return s.pickerVisible, s.matches, nil
}
func (s *surfacePhone) ChoosePickerItem(ctx context.Context, app, kind, label string) error {
	s.picked = label
	s.pickerVisible = false
	s.state["outcome"] = "ready"
	return nil
}

func TestCaseSystemChoice(t *testing.T) {
	cases := []struct {
		name, kind, choice, text string
		buttons                  []string
		want, selected           string
		first                    bool
	}{
		{"allow mic", "microphone", "whileUsing", "是否允许使用麦克风？", []string{"不允许", "仅在使用中允许"}, "passed", "仅在使用中允许", true},
		{"deny", "camera", "deny", "Allow app to use the camera?", []string{"Allow", "Don't Allow"}, "passed", "Don't Allow", true},
		{"already allowed", "microphone", "allow", "", nil, "passed", "", false},
		{"first prompt missing", "microphone", "allow", "", nil, "inconclusive", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tap := step("open", "tap")
			tap.After = &protocol.Locator{Using: "id", Value: "outcome"}
			tap.Permission = &protocol.CasePermission{Kind: tc.kind, Choice: tc.choice, RequirePrompt: tc.first}
			j := journal(tap, step("outcome", "assertVisible"))
			p := &surfacePhone{}
			p.foreground = fixtureApp
			p.state = map[string]string{"open": "Open"}
			p.options = tc.buttons
			p.tap = func(context.Context, string) error {
				p.prompt = tc.text
				if tc.text == "" {
					p.state["outcome"] = "ready"
				}
				return nil
			}
			r, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
			if err != nil || r == nil || r.Verdict != tc.want || p.picked != tc.selected || len(p.taps) != 1 || p.images != 0 {
				t.Fatalf("result=%+v err=%v selected=%s taps=%v", r, err, p.picked, p.taps)
			}
		})
	}
}

func TestSystemSelectionSurvivesLostClickResponse(t *testing.T) {
	tap := step("open", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "outcome"}
	tap.Permission = &protocol.CasePermission{Kind: "camera", Choice: "allow"}
	j := journal(tap)
	p := &surfacePhone{}
	p.foreground = fixtureApp
	p.state = map[string]string{"open": "Open"}
	p.tap = func(context.Context, string) error {
		p.prompt = "是否允许使用相机？"
		p.options = []string{"允许"}
		return nil
	}
	e := Executor{Store: recoveryStore(t)}
	p.disconnected = true
	r, err := e.Execute(t.Context(), p, &j)
	if !errors.Is(err, ErrDeviceDisconnected) || r != nil {
		t.Fatalf("%+v %v", r, err)
	}
	stored, err := e.Store.Load()
	if err != nil || len(stored) != 1 || stored[0].SystemChoice != "sent" {
		t.Fatalf("lost intent: %v %v", stored, err)
	}
	// The lost driver response proves only that the command was sent.
	p.state["outcome"] = "camera_granted"
	r, err = e.Execute(t.Context(), p, &stored[0])
	if err != nil || r.Verdict != "passed" || len(p.taps) != 1 {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestPickerMatchesAndFallsBack(t *testing.T) {
	for _, tc := range []struct {
		name, label string
		count       int
		manual      bool
	}{{"unique", "test.pdf", 1, false}, {"duplicate", "test.pdf", 2, true}, {"subjective", "", 4, true}} {
		t.Run(tc.name, func(t *testing.T) {
			tap := step("open", "tap")
			tap.After = &protocol.Locator{Using: "id", Value: "outcome"}
			tap.Picker = &protocol.CasePicker{Kind: "file", Label: tc.label}
			j := journal(tap, step("outcome", "assertVisible"))
			p := &surfacePhone{}
			p.foreground = fixtureApp
			p.matches = tc.count
			p.state = map[string]string{"open": "Open"}
			p.tap = func(context.Context, string) error { p.pickerVisible = true; return nil }
			human := false
			e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					human = true
					p.pickerVisible = false
					p.state["outcome"] = "ready"
				}
				return h, now, nil
			}}
			r, err := e.Execute(t.Context(), p, &j)
			if err != nil || r == nil || r.Verdict != "passed" || tc.manual != human || len(p.taps) != 1 || (!human && p.picked != tc.label) || (human && p.picked != "") {
				t.Fatalf("result=%+v err=%v human=%v picked=%s", r, err, human, p.picked)
			}
		})
	}
}

// An embedded picker may expose only the host app while its import is pending.
type embeddedPicker struct {
	surfacePhone
	reads int
}

func (p *embeddedPicker) Find(ctx context.Context, target protocol.Locator) ([]Element, error) {
	p.reads++
	if p.reads == 2 {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return p.surfacePhone.Find(ctx, target)
}

func TestEmbeddedPickerWaitsForImportAfterLastPollTimesOut(t *testing.T) {
	tap := step("open", "tap")
	tap.TimeoutMs = 650
	tap.After = &protocol.Locator{Using: "id", Value: "imported"}
	tap.Picker = &protocol.CasePicker{Kind: "file", Label: "sample.txt"}
	j := journal(tap)
	j.PendingStep = tap.ID
	p := &embeddedPicker{}
	p.foreground = fixtureApp
	p.state = map[string]string{}
	e := Executor{Store: recoveryStore(t)}
	err := e.verifyReceipt(t.Context(), p, &j, tap, true, &verificationTimes{})
	var challenge *HumanChallenge
	if !errors.As(err, &challenge) || challenge.Kind != "picker" || p.reads != 2 {
		t.Fatalf("expected picker handoff, reads=%d err=%v", p.reads, err)
	}
	j.HandoffChallenge = "picker"
	if done, err := challengeCleared(t.Context(), p, &j, true, nil, nil); done || err != nil {
		t.Fatalf("host alone cleared handoff: %t, %v", done, err)
	}
	p.state["imported"] = "verified"
	if done, err := challengeCleared(t.Context(), p, &j, true, nil, nil); !done || err != nil {
		t.Fatalf("import not recognized: %t, %v", done, err)
	}
}

func TestPermissionScreenFallbackCannotChooseIncompatibleScopeOrAnotherKind(t *testing.T) {
	for _, tc := range []struct {
		name, text, button, model string
		selectIt, consult         bool
	}{
		{"localized once", "Allow access to microphone?", "Just for this test", "Just for this test", true, true},
		{"wider scope", "Allow access to microphone?", "Allow Always", "Allow Always", false, true},
		{"different kind", "Allow access to camera?", "Just for this test", "Just for this test", false, false},
		{"abstains", "Allow access to microphone?", "Just for this test", "", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tap := step("open", "tap")
			tap.After = &protocol.Locator{Using: "id", Value: "outcome"}
			tap.Permission = &protocol.CasePermission{Kind: "microphone", Choice: "allowOnce"}
			j := journal(tap)
			j.PendingTapProof = true
			j.PendingStep = tap.ID
			p := &surfacePhone{}
			p.foreground = fixtureApp
			p.state = map[string]string{}
			p.prompt = tc.text
			p.options = []string{tc.button}
			e := Executor{Store: recoveryStore(t), PermissionVision: func(context.Context, protocol.PermissionVisionRequest) (string, error) { return tc.model, nil }}
			_, err := e.observePermission(t.Context(), p, &j, tap)
			var challenge *HumanChallenge
			if tc.selectIt != errors.Is(err, errChoiceSent) || tc.selectIt != (p.picked != "") || tc.consult != (p.images == 1) || !tc.selectIt && !errors.As(err, &challenge) {
				t.Fatalf("selection=%s screens=%d err=%v", p.picked, p.images, err)
			}
		})
	}
}
