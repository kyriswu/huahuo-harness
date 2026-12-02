package runner

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type evidencePhone struct {
	*navigationPhone
	read func(context.Context, protocol.Locator) ([]Element, error)
}

func (p evidencePhone) Find(ctx context.Context, l protocol.Locator) ([]Element, error) {
	if p.read != nil {
		return p.read(ctx, l)
	}
	return p.navigationPhone.Find(ctx, l)
}

func TestTapRequiresNewEvidence(t *testing.T) {
	for _, tc := range []struct {
		name, before, after, want string
		assertText, lost          bool
		wantTaps                  int
	}{
		{"already visible", "history", "history", "blocked", false, false, 0},
		{"newly visible", "", "history", "passed", false, false, 1},
		{"text changed", "idle", "sent", "passed", true, false, 1},
		{"acknowledged but text unchanged", "idle", "idle", "needs-review", true, false, 1},
		{"expected text already visible", "sent", "sent", "blocked", true, false, 0},
		{"lost receipt then text changed", "idle", "sent", "passed", true, true, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, j := newNavigationTest(t, protocol.Android, "返回")
			tap, status := step("send", "tap"), step("status", "assertVisible")
			tap.After = &status.Target
			if tc.assertText {
				expected := "sent"
				status.Action, status.ExpectedText = "assertText", &expected
			}
			j.Assignment.Job.Steps = []protocol.Step{tap, status}
			p.state["send"] = "Send"
			if tc.before != "" {
				p.state["status"] = tc.before
			}
			p.tap = func(context.Context, string) error {
				p.state["status"] = tc.after
				if tc.lost {
					return ErrDeviceDisconnected
				}
				return nil
			}
			e := Executor{Store: recoveryStore(t)}
			r, err := e.Execute(context.Background(), p, &j)
			if tc.lost {
				if !errors.Is(err, ErrDeviceDisconnected) || r != nil {
					t.Fatalf("first attempt=%v %v", r, err)
				}
				all, loadErr := e.Store.Load()
				if loadErr != nil || len(all) != 1 {
					t.Fatal(all, loadErr)
				}
				j = all[0]
				r, err = e.Execute(context.Background(), p, &j)
				if err != nil {
					t.Fatal(err)
				}
			}
			if err != nil || r == nil || r.Verdict != tc.want || len(p.taps) != tc.wantTaps {
				t.Fatalf("result=%v err=%v taps=%v", r, err, p.taps)
			}
			if tc.want == "blocked" && (j.PendingStep != "" || !strings.Contains(r.Message, "点击前")) {
				t.Fatal(j.PendingStep, r)
			}
		})
	}
}

func TestUnobservablePageDoesNotFailProductAssertion(t *testing.T) {
	for _, mode := range []string{"disabled", "report", "wait", "readable-missing", "wrong-text", "unreadable-baseline"} {
		t.Run(mode, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.IOS, "录音列表")
			e := Executor{Store: recoveryStore(t)}
			p := evidencePhone{navigationPhone: phone, read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
				if mode == "readable-missing" {
					return nil, nil
				}
				if mode == "wrong-text" {
					return []Element{{Ref: "title", Text: "wrong", Visible: true}}, nil
				}
				if mode == "unreadable-baseline" && l.Value == "submit" {
					return []Element{{Ref: "submit", Visible: true}}, nil
				}
				return nil, ErrUIUnavailable
			}}
			want := "blocked"
			switch mode {
			case "report", "wait":
				j.Assignment.Job.Recovery.MaxAttempts = 1
				e.Vision = func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
					return protocol.VisionAssessment{Decision: mode}, nil
				}
			case "wrong-text", "readable-missing":
				want = "failed"
			case "unreadable-baseline":
				s := step("submit", "tap")
				s.After = &protocol.Locator{Using: "id", Value: "receipt"}
				j.Assignment.Job.Steps = []protocol.Step{s}
			}
			r, err := e.Execute(context.Background(), p, &j)
			if err != nil || r == nil || r.Verdict != want || len(p.taps) != 0 {
				t.Fatalf("result=%v err=%v taps=%v", r, err, p.taps)
			}
		})
	}
}

func TestAbandonedNavigationRechecksOriginalStepAfterHumanSwitchedApps(t *testing.T) {
	p, j := newNavigationTest(t, protocol.IOS, "录音列表")
	j.Assignment.Job.Recovery.Reactivate = true
	e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
		p.foreground = "com.example.other"
		p.state["record-list"] = "我的录音"
		return protocol.VisionAssessment{Decision: "navigate", TargetText: "录音列表"}, nil
	}}
	r, err := e.Execute(context.Background(), p, &j)
	if err != nil || r == nil || r.Verdict != "passed" || !p.reopened || len(p.taps) != 0 {
		t.Fatalf("%v %v reopened=%t taps=%v", r, err, p.reopened, p.taps)
	}
}

func TestOperatorReachesOriginalTargetBeforeVisualReport(t *testing.T) {
	p, j := newNavigationTest(t, protocol.Android, "录音列表")
	e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
		p.state["record-list"] = "我的录音"
		return protocol.VisionAssessment{Decision: "report"}, nil
	}}
	r, err := e.Execute(context.Background(), p, &j)
	if err != nil || r == nil || r.Verdict != "passed" || len(p.taps) != 0 {
		t.Fatal(r, err, p.taps)
	}
}

func TestHomeDuringOriginalLookupRecoversWithinBudgetWithoutCloud(t *testing.T) {
	for _, tc := range []struct {
		name      string
		homeCount int
		want      string
		reads     int
	}{
		{"one interruption", 1, "passed", 2},
		{"repeated interruptions", 5, "blocked", 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "录音列表")
			j.Assignment.Job.Recovery.Reactivate = true
			j.Assignment.Job.Recovery.MaxAttempts = 2
			count := 0
			p := evidencePhone{navigationPhone: phone, read: func(ctx context.Context, target protocol.Locator) ([]Element, error) {
				count++
				if count <= tc.homeCount {
					phone.foreground = "com.android.launcher"
				}
				return []Element{{Ref: "title", Text: "我的录音", Visible: true}}, nil
			}}
			result, err := (Executor{Store: recoveryStore(t)}).Execute(context.Background(), p, &j)
			if err != nil || result == nil || result.Verdict != tc.want || count != tc.reads || !phone.reopened || len(phone.taps) != 0 {
				t.Fatal(result, err, count, phone.reopened, phone.taps)
			}
		})
	}
}

func TestTapWithoutConditionReportsOnlyDeviceReceipt(t *testing.T) {
	j := journal(step("tap", "tap"))
	phone := &simulatedSession{state: map[string]string{"tap": "send"}}
	result, err := (Executor{Store: recoveryStore(t)}).Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "blocked" || result.StepID != "tap" ||
		!strings.Contains(result.Message, "业务结果未核实") || len(phone.taps) != 1 || j.Checkpoint != 1 {
		t.Fatal(result, err, phone.taps)
	}
	message := j.Events[len(j.Events)-1].Message
	if !strings.Contains(message, "点击回执") || !strings.Contains(message, "业务效果待核实") {
		t.Fatal(message)
	}
}

func TestCompletedCaseRetainsProcessExitAcrossRestart(t *testing.T) {
	for _, tc := range []struct{ name, kind, process, verdict, summary string }{
		{"returned from Home", "recovery", "same", "passed", "All steps completed."},
		{"unknown process", "warning", "unknown", "passed", "All steps completed."},
		{"process terminated", "warning", "restarted", "passed", "进程曾退出"},
		{"OS crash evidence", "warning", "crashed", "failed", "执行期间崩溃"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			j := journal(step("title", "assertVisible"))
			j.Events = []protocol.Event{{Sequence: 1, Kind: tc.kind, StepID: "title", AppProcess: tc.process, Message: "Recovered."}}
			store := recoveryStore(t)
			if err := store.Save(&j); err != nil {
				t.Fatal(err)
			}
			saved, err := store.Load()
			if err != nil || len(saved) != 1 {
				t.Fatal(saved, err)
			}
			phone := &simulatedSession{state: map[string]string{"title": "登录"}}
			result, err := (Executor{Store: store}).Execute(context.Background(), phone, &saved[0])
			if err != nil || result == nil || result.Verdict != tc.verdict || !strings.Contains(result.Message, tc.summary) ||
				(tc.verdict == "failed" && result.StepID != "title") {
				t.Fatal(result, err)
			}
		})
	}
}

type editingPhone struct {
	*navigationPhone
	writes     int
	disconnect bool
}

func (p *editingPhone) TypeText(_ context.Context, ref, text string) error {
	p.writes++
	p.state[ref] = text
	if p.disconnect {
		return ErrDeviceDisconnected
	}
	return nil
}

func TestInputRequiresNewExactTextAndDoesNotRepeatOnResume(t *testing.T) {
	for _, mode := range []string{"new", "preexisting", "disconnect"} {
		t.Run(mode, func(t *testing.T) {
			base, j := newNavigationTest(t, protocol.IOS, "返回")
			p := &editingPhone{navigationPhone: base, disconnect: mode == "disconnect"}
			input := step("title", "typeText")
			title := "花火，草稿"
			input.ExpectedText = &title
			input.After = &input.Target
			j.Assignment.Job.Steps = []protocol.Step{input}
			p.state["title"] = "原占位符"
			if mode == "preexisting" {
				p.state["title"] = title
			}
			e := Executor{Store: recoveryStore(t)}
			result, err := e.Execute(t.Context(), p, &j)
			if mode == "disconnect" {
				if !errors.Is(err, ErrDeviceDisconnected) || j.PendingStep != "title" {
					t.Fatalf("interrupted input: %#v, %v", result, err)
				}
				result, err = e.Execute(t.Context(), p, &j)
			}
			want, writes := "passed", 1
			if mode == "preexisting" {
				want, writes = "blocked", 0
			}
			if err != nil || result == nil || result.Verdict != want || p.writes != writes {
				t.Fatalf("got %#v, %v, writes=%d", result, err, p.writes)
			}
		})
	}
}

func TestNavigationFromDeviceDetails(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		for _, scenario := range []string{"already open", "opens during assessment", "open normally", "must tap", "both markers visible", "wrong model", "pending tap", "further assertion fails"} {
			t.Run(platform+"/"+scenario, func(t *testing.T) {
				open := step("open-details", "tap")
				open.Purpose, open.TimeoutMs = "navigation", 12
				model := "Fixture 03"
				details := step("hardware-model", "assertText")
				details.ExpectedText, details.TimeoutMs = &model, 12
				open.After = &details.Target
				j := journal(open, details)
				j.Assignment.Job.Platform = platform
				p := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp,
					screenshot: func() ([]byte, error) { return fixturePNG(t), nil }}}
				p.state = map[string]string{details.ID: model}
				want, taps, calls := "passed", 0, 0
				switch scenario {
				case "already open":
					j.Assignment.Job.Recovery.MaxAttempts = 1
				case "opens during assessment":
					delete(p.state, details.ID)
					j.Assignment.Job.Recovery.MaxAttempts = 1
					calls = 1
				case "open normally":
					delete(p.state, details.ID)
					p.state[open.ID] = "打开详情"
					p.tap = func(context.Context, string) error { p.state[details.ID] = model; return nil }
					taps = 1
				case "must tap":
					open.Purpose = ""
					j.Assignment.Job.Steps[0] = open
					want = "failed"
				case "both markers visible":
					p.state[open.ID] = "打开详情"
					want = "blocked"
				case "wrong model":
					p.state[details.ID] = "Fixture 04"
					want = "failed"
				case "pending tap":
					j.PendingStep, j.PendingTapProof = open.ID, true
				case "further assertion fails":
					next := step("firmware", "assertVisible")
					next.TimeoutMs = 12
					j.Assignment.Job.Steps = append(j.Assignment.Job.Steps, next)
					want = "failed"
				}
				asked := 0
				e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
					asked++
					if scenario == "opens during assessment" {
						p.state[details.ID] = model
					}
					return protocol.VisionAssessment{Decision: "report"}, nil
				}}
				result, err := e.Execute(t.Context(), p, &j)
				if err != nil || result == nil || result.Verdict != want || len(p.taps) != taps || asked != calls {
					t.Fatalf("result=%+v err=%v taps=%v assessments=%d", result, err, p.taps, asked)
				}
				if scenario == "further assertion fails" && result.StepID != "firmware" {
					t.Fatal(result)
				}
				observed := false
				for _, ev := range j.Events {
					if ev.Kind == "step" && ev.StepID == open.ID {
						observed = strings.Contains(ev.Message, "已在目标页面")
					}
				}
				if observed != (scenario == "already open" || scenario == "opens during assessment" || scenario == "further assertion fails") {
					t.Fatalf("navigation receipt: %+v", j.Events)
				}
			})
		}
	}
}

func TestPreopenedPageNeedsStableUnobscuredEvidence(t *testing.T) {
	for _, scene := range []string{"another app", "lock during read", "permission over details", "model changes during read"} {
		t.Run(scene, func(t *testing.T) {
			open := step("open-details", "tap")
			model := "Fixture 03"
			check := step("model", "assertText")
			check.ExpectedText = &model
			open.Purpose, open.After = "navigation", &check.Target
			j := journal(open, check)
			phone := &explicitHandoffPhone{recoverySession: recoverySession{foreground: fixtureApp}}
			phone.state = map[string]string{"model": model}
			switch scene {
			case "another app":
				phone.foreground = "com.example.other"
			case "lock during read":
				phone.afterFind = func() { phone.locked = true }
			case "permission over details":
				phone.afterFind = func() { phone.alert = &Alert{Kind: "permission"} }
			case "model changes during read":
				phone.afterFind = func() { phone.state["model"] = "Fixture 04" }
			}
			r := stepRecovery{step: open, journal: &j, session: phone}
			if r.checkNavigationDestination(t.Context(), time.Second) == errNavigationAlreadyOpen {
				t.Fatal("accepted a stale or covered destination")
			}
		})
	}
}
