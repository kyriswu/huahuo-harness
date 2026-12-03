package runner

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"slices"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type navigationPhone struct {
	recoverySession
	label    string
	platform string
	matches  int
}

func (s *navigationPhone) Find(ctx context.Context, target protocol.Locator) ([]Element, error) {
	if target.Using == "id" {
		return s.simulatedSession.Find(ctx, target)
	}
	androidLabel := `new UiSelector().text("` + s.label + `");new UiSelector().description("` + s.label + `")`
	iosLabel := `visible == 1 AND enabled == 1 AND (label == "` + s.label + `" OR name == "` + s.label + `")`
	if (s.platform == protocol.Android && target.Using == "-android uiautomator" && target.Value == androidLabel) ||
		(s.platform == protocol.IOS && target.Using == "-ios predicate string" && target.Value == iosLabel) {
		var matches []Element
		for range s.matches {
			matches = append(matches, Element{Ref: "nav", Visible: true})
		}
		return matches, nil
	}
	return nil, errors.New("unapproved navigation locator")
}

func newNavigationTest(t *testing.T, platform, label string) (*navigationPhone, Journal) {
	t.Helper()
	phone := &navigationPhone{label: label, platform: platform, matches: 1, recoverySession: recoverySession{
		simulatedSession: simulatedSession{state: map[string]string{}}, foreground: fixtureApp,
		screenshot: func() ([]byte, error) { return fixturePNG(t), nil },
	}}
	check := step("record-list", "assertText")
	expected := "我的录音"
	check.ExpectedText, check.TimeoutMs = &expected, 10
	j := journal(check)
	j.Assignment.Job.Platform = platform
	j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 3, NavigationLabels: []string{"录音列表"}}
	return phone, j
}

type verifiedCapturePhone struct {
	*navigationPhone
	wantTime time.Duration
}

func (p verifiedCapturePhone) Screenshot(ctx context.Context) ([]byte, error) {
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) < p.wantTime {
		return nil, context.DeadlineExceeded
	}
	return p.navigationPhone.Screenshot(ctx)
}

func TestVisualRecoveryAllowsTimeForScopedCapture(t *testing.T) {
	session, j := newNavigationTest(t, protocol.Android, "录音列表")
	phone := verifiedCapturePhone{navigationPhone: session, wantTime: 10 * time.Second}
	requested := false
	executor := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
		requested = len(request.Screenshot) != 0
		session.state["record-list"] = "我的录音"
		return protocol.VisionAssessment{Decision: "report"}, nil
	}}
	result, err := executor.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || !requested {
		t.Fatalf("scoped capture requested=%v result=%+v err=%v", requested, result, err)
	}
}

func TestVisualLoopReobservesAndChecksOriginalAssertion(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		t.Run(platform, func(t *testing.T) {
			phone, j := newNavigationTest(t, platform, "录音列表")
			screen := recoveryTestFrame(t, color.White, color.White)
			phone.screenshot = func() ([]byte, error) { return screen, nil }
			phone.tap = func(ctx context.Context, ref string) error {
				phone.state["record-list"] = "我的录音"
				return nil
			}
			var calls []int
			e := Executor{Store: recoveryStore(t), Vision: func(ctx context.Context, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
				calls = append(calls, request.Round)
				if request.Kind != "missing-target" || !slices.Contains(request.NavigationLabels, "录音列表") || len(request.Screenshot) == 0 {
					t.Fatal(request)
				}
				if request.Round == 1 {
					if request.PreviousOutcome != "" {
						t.Fatal(request.PreviousOutcome)
					}
					screen = recoveryTestFrame(t, color.Black, color.White)
					return protocol.VisionAssessment{Decision: "wait"}, nil
				}
				if request.Round != 2 || request.PreviousOutcome != "target-still-missing" {
					t.Fatal(request)
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: "录音列表"}, nil
			}}
			result, err := e.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != "passed" || !slices.Equal(calls, []int{1, 2}) ||
				!slices.Equal(phone.taps, []string{"nav"}) || j.Checkpoint != 1 || j.VisualRecovery.Round != 0 {
				t.Fatalf("result=%v err=%v calls=%v taps=%v", result, err, calls, phone.taps)
			}
			ev := j.Events[len(j.Events)-1]
			if ev.RecoveryReceipt == nil || *ev.RecoveryReceipt != (protocol.RecoveryReceipt{Round: 2, Outcome: "verified"}) {
				t.Fatal(ev)
			}
		})
	}
}

func TestReplayLoading(t *testing.T) {
	for _, tc := range []struct {
		name       string
		ready      bool
		verdict    string
		checkpoint int
	}{
		{"persistent", false, "failed", 0},
		{"ready-during-local-recheck", true, "passed", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "录音列表")
			loading := recoveryTestFrame(t, color.White, color.White)
			clockChanged := recoveryTestFrame(t, color.White, color.Black)
			captures := 0
			phone.screenshot = func() ([]byte, error) {
				captures++
				if captures == 1 {
					return loading, nil
				}
				if tc.ready {
					phone.state["record-list"] = "我的录音"
				}
				return clockChanged, nil
			}
			store := recoveryStore(t)
			var rounds []int
			e := Executor{Store: store, Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				rounds = append(rounds, r.Round)
				return protocol.VisionAssessment{Decision: "wait"}, nil
			}}
			start := time.Now()
			result, err := e.Execute(t.Context(), phone, &j)
			elapsed := time.Since(start)
			if err != nil || result == nil {
				t.Fatal(result, err)
			}
			t.Logf("verdict=%s checkpoint=%d/1 model rounds=%v taps=%d wall=%s human wait=0 execution=%s",
				result.Verdict, j.Checkpoint, rounds, len(phone.taps), elapsed, elapsed)
			if result.Verdict != tc.verdict || j.Checkpoint != tc.checkpoint || captures < 2 ||
				!slices.Equal(rounds, []int{1}) || len(phone.taps) != 0 {
				t.Fatalf("want %s checkpoint %d, local recheck with one model call and no taps", tc.verdict, tc.checkpoint)
			}
		})
	}
}

func TestNavigationTimeoutChecksOriginalTargetWithoutRepeatingTap(t *testing.T) {
	for _, targetVisible := range []bool{true, false} {
		phone, j := newNavigationTest(t, protocol.IOS, "返回")
		phone.tap = func(context.Context, string) error {
			if targetVisible {
				phone.state["record-list"] = "我的录音"
			}
			return context.DeadlineExceeded
		}
		calls := 0
		e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			calls++
			return protocol.VisionAssessment{Decision: "navigate", TargetText: "返回"}, nil
		}}
		result, err := e.Execute(t.Context(), phone, &j)
		want := "needs-review"
		if targetVisible {
			want = "passed"
		}
		if err != nil || result == nil || result.Verdict != want || calls != 1 || len(phone.taps) != 1 {
			t.Fatalf("visible=%v result=%v err=%v calls=%d taps=%v", targetVisible, result, err, calls, phone.taps)
		}
	}
}

func TestVisualNavigationIntentSurvivesDisconnectAndNeverReplays(t *testing.T) {
	for _, originalVisible := range []bool{false, true} {
		phone, j := newNavigationTest(t, protocol.Android, "去登录")
		store := recoveryStore(t)
		phone.tap = func(ctx context.Context, ref string) error {
			loaded, err := store.Load()
			if err != nil || len(loaded) != 1 || !loaded[0].VisualRecovery.Pending ||
				!slices.Equal(loaded[0].VisualRecovery.Navigation, []string{"去登录"}) {
				t.Fatal(loaded, err)
			}
			if originalVisible {
				phone.state["record-list"] = "我的录音"
			}
			return ErrDeviceDisconnected
		}
		calls := 0
		e := Executor{Store: store, Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			calls++
			return protocol.VisionAssessment{Decision: "navigate", TargetText: "去登录"}, nil
		}}
		res, err := e.Execute(context.Background(), phone, &j)
		if res != nil || !errors.Is(err, ErrDeviceDisconnected) {
			t.Fatal(res, err)
		}
		loaded, err := store.Load()
		if err != nil {
			t.Fatal(err)
		}
		res, err = e.Execute(context.Background(), phone, &loaded[0])
		want := "needs-review"
		if originalVisible {
			want = "passed"
		}
		if res == nil || res.Verdict != want || err != nil || calls != 1 || len(phone.taps) != 1 {
			t.Fatal(res, err, calls, phone.taps)
		}
	}
}

func TestVisualLoopRejectsUnsafeRepeatedAndAmbiguousActions(t *testing.T) {
	for _, tc := range []struct {
		label                string
		matches, calls, taps int
	}{
		{"删除录音列表", 1, 1, 0}, {"发送验证码", 1, 1, 0}, {"未授权详情", 1, 1, 0},
		{"录音列表", 2, 1, 0}, {"录音列表", 1, 1, 1},
	} {
		t.Run(tc.label, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, tc.label)
			j.Assignment.Job.Recovery.NavigationLabels = append(j.Assignment.Job.Recovery.NavigationLabels, "删除录音列表")
			phone.matches = tc.matches
			calls := 0
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
				calls++
				if slices.Contains(r.NavigationLabels, "删除录音列表") {
					t.Fatal(r)
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: tc.label}, nil
			}}
			res, err := e.Execute(context.Background(), phone, &j)
			if err != nil || res == nil || res.Verdict == "passed" || len(phone.taps) != tc.taps || calls != tc.calls {
				t.Fatal(res, err, calls, phone.taps)
			}
		})
	}
}

func TestLegacyVisualBudgetAndOperatorIntervention(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "去登录")
	store := recoveryStore(t)
	j.Assignment.Job.Recovery.MaxAttempts, j.VisionRequested = 1, true
	calls := 0
	e := Executor{Store: store, Vision: func(ctx context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		calls++
		phone.state["record-list"] = "我的录音" // an operator completed this during model inference
		return protocol.VisionAssessment{Decision: "navigate", TargetText: "去登录"}, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if result == nil || result.Verdict != "failed" || err != nil || calls != 0 {
		t.Fatal(result, err, calls)
	}
	j.Assignment.Job.Recovery.MaxAttempts = 3
	result, err = e.Execute(context.Background(), phone, &j)
	if result == nil || result.Verdict != "passed" || err != nil || len(phone.taps) > 0 || calls != 1 ||
		j.Events[len(j.Events)-1].RecoveryReceipt != nil {
		t.Fatal(result, err, phone.taps, calls)
	}
}

func TestVisualLoopCannotNavigateUnderChangedForeground(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.IOS, "返回")
	e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
		phone.foreground = "com.example.other"
		return protocol.VisionAssessment{Decision: "navigate", TargetText: "返回"}, nil
	}}
	r, err := e.Execute(context.Background(), phone, &j)
	if r == nil || r.Verdict != "blocked" || err != nil || len(phone.taps) != 0 {
		t.Fatal(r, err, phone.taps)
	}
}

func TestVisualLoopUnexpectedAlertCanWaitThenDismiss(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "返回")
	screen := recoveryTestFrame(t, color.White, color.White)
	phone.screenshot = func() ([]byte, error) { return screen, nil }
	phone.alert = &Alert{Text: "Optional", Buttons: []string{"Close"}}
	phone.state["record-list"] = "我的录音"
	var kinds []string
	e := Executor{Store: recoveryStore(t), Vision: func(ctx context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		kinds = append(kinds, r.Kind)
		if r.Round == 1 {
			screen = recoveryTestFrame(t, color.Black, color.White)
			return protocol.VisionAssessment{Decision: "wait"}, nil
		}
		if r.Round != 2 || r.PreviousOutcome != "alert-still-present" {
			t.Fatal(r)
		}
		return protocol.VisionAssessment{Decision: "dismiss", ButtonLabel: "Close"}, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || strings.Join(kinds, ",") != "unexpected-alert,unexpected-alert" || phone.clicks != 1 {
		t.Fatal(result, err, kinds, phone.clicks)
	}
}

func TestVisionRPCReusesTheSameRoundWithoutReplayingActions(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "录音列表")
	var requests []protocol.VisionRequest
	phone.tap = func(context.Context, string) error { phone.state["record-list"] = "我的录音"; return nil }
	e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		requests = append(requests, r)
		if len(requests) <= 2 {
			return protocol.VisionAssessment{}, &cloud.StatusError{Operation: "vision", Status: 425}
		}
		return protocol.VisionAssessment{Decision: "navigate", TargetText: "录音列表"}, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || len(requests) != 3 ||
		requests[0].Round != 1 || requests[1].Round != 1 || requests[2].Round != 1 || !bytes.Equal(requests[0].Screenshot, requests[2].Screenshot) || !bytes.Equal(requests[0].Screenshot, requests[1].Screenshot) ||
		!slices.Equal(phone.taps, []string{"nav"}) {
		t.Fatal(result, err, len(requests), phone.taps)
	}
}

func TestUnavailableVisionRechecksWithoutReportingAProductFailure(t *testing.T) {
	for _, operator := range []bool{false, true} {
		phone, j := newNavigationTest(t, protocol.Android, "录音列表")
		calls := 0
		e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			calls++
			if operator {
				phone.state["record-list"] = "我的录音"
			}
			return protocol.VisionAssessment{}, &cloud.StatusError{Operation: "vision", Status: 503}
		}}
		result, err := e.Execute(context.Background(), phone, &j)
		want := "blocked"
		if operator {
			want = "passed"
		}
		if err != nil || result == nil || result.Verdict != want || calls != 2 || len(phone.taps) != 0 {
			t.Fatal(result, err, calls, phone.taps)
		}
	}
}

func recoveryTestFrame(t *testing.T, background, bar color.Color) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 80, 100))
	draw.Draw(img, img.Bounds(), image.NewUniform(background), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(0, 0, 80, 8), image.NewUniform(bar), image.Point{}, draw.Src)
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestNewPageDiscardsStaleNavigateEvenWithTheSameVisibleLabel(t *testing.T) {
	white := recoveryTestFrame(t, color.White, color.White)
	changedBar := recoveryTestFrame(t, color.White, color.Black)
	changedPage := recoveryTestFrame(t, color.Black, color.White)
	if !sameRecoveryView(white, changedBar) || sameRecoveryView(white, changedPage) {
		t.Fatal("app-body comparison mismatch")
	}
	phone, j := newNavigationTest(t, protocol.IOS, "返回")
	screen := white
	phone.screenshot = func() ([]byte, error) { return screen, nil }
	calls := 0
	e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		calls++
		if r.Round == 1 {
			screen = changedPage
			return protocol.VisionAssessment{Decision: "navigate", TargetText: "返回"}, nil
		}
		if r.PreviousOutcome != "screen-changed" {
			t.Fatal(r)
		}
		return protocol.VisionAssessment{Decision: "report"}, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict == "passed" || len(phone.taps) != 0 || calls != 2 {
		t.Fatal(result, err, phone.taps, calls)
	}
}

func TestTransientScreenshotErrorCanUseSameVisualRound(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "去登录")
	observation := 0
	phone.screenshot = func() ([]byte, error) {
		observation++
		if observation == 1 {
			return nil, ErrUIUnavailable
		}
		return fixturePNG(t), nil
	}
	e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		if r.Round != 1 {
			t.Fatal(r)
		}
		phone.state["record-list"] = "我的录音"
		return protocol.VisionAssessment{Decision: "wait"}, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || observation != 2 {
		t.Fatal(result, err, observation)
	}
}

func TestVisualLoopRecoversFromWrongPageBeforeExecutingOriginalTap(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.IOS, "录音列表")
	phone.foreground = "com.example.launcher"
	j.Assignment.Job.Recovery.Reactivate = true
	tap := step("open-row", "tap")
	tap.TimeoutMs = 15
	tap.After = &protocol.Locator{Using: "id", Value: "record-details"}
	j.Assignment.Job.Steps = []protocol.Step{tap}
	store := recoveryStore(t)
	phone.tap = func(ctx context.Context, ref string) error {
		switch ref {
		case "nav":
			phone.state["open-row"] = "打开录音"
		case "open-row":
			phone.state["record-details"] = "录音详情"
		default:
			t.Fatal(ref)
		}
		return nil
	}
	e := Executor{Store: store, Vision: func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		if !phone.reopened || phone.foreground != fixtureApp || r.Kind != "missing-target" || r.StepID != "open-row" {
			t.Fatal(r)
		}
		return protocol.VisionAssessment{Decision: "navigate", TargetText: "录音列表"}, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || !slices.Equal(phone.taps, []string{"nav", "open-row"}) || j.Checkpoint != 1 {
		t.Fatal(result, err, phone.taps)
	}
}

func TestRestartResumesUnansweredDecisionAtTheSameRound(t *testing.T) {
	for _, delivered := range []bool{false, true} {
		phone, j := newNavigationTest(t, protocol.Android, "录音列表")
		j.Assignment.Job.Recovery.MaxAttempts = 1 // even a one-round job can recover this receipt
		store := recoveryStore(t)
		ctx, cancel := context.WithCancel(context.Background())
		atServer := 0
		var reserved protocol.VisionRequest
		e := Executor{Store: store, Publish: func(events []protocol.Event) {
			if !delivered && strings.Contains(events[len(events)-1].Message, "正在请求云端判断") {
				cancel()
			}
		}, Vision: func(ctx context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
			atServer++
			reserved = r
			cancel() // server committed its judgment, response was lost
			return protocol.VisionAssessment{}, ctx.Err()
		}}
		result, err := e.Execute(ctx, phone, &j)
		cancel()
		if err != nil || result != nil || (delivered && atServer != 1) || (!delivered && atServer != 0) {
			t.Fatal(result, err, atServer)
		}
		restored, err := store.Load()
		if err != nil || len(restored) != 1 || !restored[0].VisualRecovery.AwaitingDecision ||
			restored[0].VisualRecovery.Round != 1 || restored[0].Checkpoint != 0 || len(phone.taps) != 0 {
			t.Fatal(restored, err, phone.taps)
		}
		e.Publish = nil
		phone.tap = func(context.Context, string) error { phone.state["record-list"] = "我的录音"; return nil }
		e.Vision = func(_ context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
			if !r.Resume || r.Round != 1 || r.PreviousOutcome != "" ||
				(delivered && (!bytes.Equal(reserved.Screenshot, r.Screenshot) || !slices.Equal(reserved.NavigationLabels, r.NavigationLabels))) {
				t.Fatal(r)
			}
			return protocol.VisionAssessment{Decision: "navigate", TargetText: "录音列表"}, nil
		}
		result, err = e.Execute(context.Background(), phone, &restored[0])
		if err != nil || result == nil || result.Verdict != "passed" || !slices.Equal(phone.taps, []string{"nav"}) {
			t.Fatal(result, err, phone.taps)
		}
	}
}

func TestResumeWithChangedEvidenceCannotActOnPriorDecision(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.IOS, "返回")
	j.VisionRequested = true
	j.VisualRecovery = VisualRecovery{Round: 2, AwaitingDecision: true, RequestOutcome: "target-still-missing", Outcome: "action-unavailable"}
	calls := 0
	e := Executor{Store: recoveryStore(t), Vision: func(ctx context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		if !r.Resume || r.Round != 2 || r.PreviousOutcome != "target-still-missing" {
			t.Fatal(r)
		}
		calls++
		return protocol.VisionAssessment{}, &cloud.StatusError{Operation: "vision", Status: 409}
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "blocked" || j.Checkpoint != 0 || len(phone.taps) != 0 || calls != 1 ||
		!j.VisualRecovery.AwaitingDecision {
		t.Fatal(result, err, j, phone.taps, calls)
	}
}

func TestInFlightPollCannotExceedTheRoundDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	calls := 0
	_, err := requestVisionDecision(ctx, func(ctx context.Context, r protocol.VisionRequest) (protocol.VisionAssessment, error) {
		calls++
		return protocol.VisionAssessment{}, &cloud.StatusError{Operation: "vision", Status: 425}
	}, protocol.VisionRequest{Round: 1})
	if !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Fatal(err, calls)
	}
}

func TestReviewedAssertionWaitsForAnOperatorDecision(t *testing.T) {
	for _, choice := range []string{"recheck", "phone-updated", "skipped", "stopped"} {
		t.Run(choice, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "录音列表")
			j.Assignment.Job.Steps = append(j.Assignment.Job.Steps, step("later", "assertVisible"))
			phone.state["later"] = "Available"
			screenChanged := make(chan struct{}, 1)
			waiting := 0
			completed := false
			executor := Executor{Store: recoveryStore(t), ScreenChanged: screenChanged,
				Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
					return protocol.VisionAssessment{Decision: "report", Disposition: "assertion-review", Reason: "当前在列表，未见目标。"}, nil
				},
				Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
					if id != "record-list" || j.HandoffChallenge != "assertion-review" {
						t.Fatalf("unexpected handoff %s %s", id, j.HandoffChallenge)
					}
					now := time.Now().UnixMilli()
					reply := protocol.Handoff{RequestID: "392da001-1d1b-4bae-a731-afccd3137132", RunID: j.Assignment.Job.RunID,
						CaseID: j.Assignment.Job.CaseID, StepID: id, DeviceID: j.Assignment.DeviceID, State: "waiting",
						ExpiresAt: j.HandoffUntil}
					if mode == "observe" {
						completed = true
						reply.State = "completed"
						if j.HandoffProof == nil {
							t.Fatal("assertion finished without a phone observation")
						}
						return reply, now, nil
					}
					waiting++
					if waiting == 1 {
						screenChanged <- struct{}{}
						return reply, now, nil
					}
					if choice == "recheck" || choice == "phone-updated" {
						phone.state["record-list"] = "我的录音"
						if choice == "recheck" {
							reply.RecheckRevision = 1
						}
					} else {
						reply.Reply = &protocol.HandoffReply{Source: "admin", Decision: choice}
						reply.State = "completed"
						if choice == "stopped" {
							reply.State = "blocked"
						}
					}
					return reply, now, nil
				},
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			result, err := executor.Execute(ctx, phone, &j)
			if err != nil || result == nil || waiting < 2 || len(phone.taps) != 0 {
				t.Fatalf("result=%+v err=%v waiting=%d taps=%v", result, err, waiting, phone.taps)
			}
			switch choice {
			case "recheck", "phone-updated":
				if !completed || result.Verdict != "passed" || j.Checkpoint != 2 {
					t.Fatalf("original assertion did not pass on new phone proof: %+v", result)
				}
			case "skipped":
				if completed || result.Verdict != "inconclusive" || j.Checkpoint != 2 ||
					!slices.ContainsFunc(j.Events, func(e protocol.Event) bool {
						return e.CompletionSource == "operator-skipped" && e.StepID == "record-list"
					}) {
					t.Fatalf("missing skip receipt or the next step: %+v", result)
				}
			case "stopped":
				if completed || result.Verdict != "inconclusive" || j.Checkpoint != 0 || slices.Contains(phone.finds, "later") {
					t.Fatalf("case failed to stop before the next step: %+v", result)
				}
			}
		})
	}
}

type settlingAssertionPhone struct {
	*navigationPhone
	remainingReads int
}

func (p *settlingAssertionPhone) Find(ctx context.Context, target protocol.Locator) ([]Element, error) {
	if p.remainingReads > 0 && target.Value == "record-list" {
		p.remainingReads--
		if p.remainingReads == 0 {
			p.state[target.Value] = "我的录音"
		}
	}
	return p.navigationPhone.Find(ctx, target)
}

func TestSecondReadAfterReviewCanAvoidOpeningAHandoff(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "录音列表")
	session := &settlingAssertionPhone{navigationPhone: phone}
	executor := Executor{Store: recoveryStore(t),
		Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			session.remainingReads = 2
			return protocol.VisionAssessment{Decision: "report", Disposition: assertionReviewKind, Reason: "当前在列表，未见目标。"}, nil
		},
		Handoff: func(context.Context, string, string) (protocol.Handoff, int64, error) {
			t.Fatal("the second read should independently verify the assertion")
			return protocol.Handoff{}, 0, nil
		},
	}
	result, err := executor.Execute(context.Background(), session, &j)
	if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 1 {
		t.Fatalf("result=%+v error=%v checkpoint=%d", result, err, j.Checkpoint)
	}
}
