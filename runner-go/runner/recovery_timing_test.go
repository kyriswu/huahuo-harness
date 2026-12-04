package runner

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type documentPhone struct {
	*navigationPhone
	documentFrame bool
}

func (p *documentPhone) ReadAssertion(_ context.Context, target protocol.Locator) ([]Element, error) {
	if target.Value == "document-heading" && p.documentFrame {
		p.documentFrame = false
		return []Element{{Visible: true, Text: "正文标题"}}, nil
	}
	return nil, ErrUIUnavailable
}

func (p *documentPhone) CurrentAlert(ctx context.Context) (*Alert, error) {
	// A second, separate Android dump of this static page exposes only containers.
	p.documentFrame = false
	return p.navigationPhone.CurrentAlert(ctx)
}

func TestDocumentReceiptUsesFirstCompleteFrame(t *testing.T) {
	for _, resumed := range []bool{false, true} {
		nav, j := newNavigationTest(t, protocol.Android, "帮助中心")
		phone := &documentPhone{navigationPhone: nav}
		open := step("open-document", "tap")
		open.After = &protocol.Locator{Using: "id", Value: "document-heading"}
		open.TimeoutMs = 20
		j.Assignment.Job.Steps = []protocol.Step{open}
		phone.state[open.ID] = "查看说明"
		phone.tap = func(context.Context, string) error { phone.documentFrame = true; return nil }
		if resumed {
			j.PendingStep, j.PendingTapProof = open.ID, true
			phone.taps, phone.documentFrame = []string{open.ID}, true
		}
		result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), phone, &j)
		if err != nil || result == nil || result.Verdict != "passed" || len(phone.taps) != 1 {
			t.Errorf("resumed=%t result=%+v err=%v taps=%v", resumed, result, err, phone.taps)
		}
	}
}

func TestDocumentReceiptCoveredByNewPrompt(t *testing.T) {
	nav, j := newNavigationTest(t, protocol.Android, "帮助中心")
	phone := &documentPhone{navigationPhone: nav, documentFrame: true}
	open := step("open-document", "tap")
	open.After = &protocol.Locator{Using: "id", Value: "document-heading"}
	open.TimeoutMs = 20
	j.Assignment.Job.Steps = []protocol.Step{open}
	j.PendingStep, j.PendingTapProof = open.ID, true
	phone.alert = &Alert{Text: "请验证身份"}
	if err := (Executor{}).verifyTapReceipt(t.Context(), phone, &j, open, true, nil); err == nil || len(phone.taps) != 0 {
		t.Fatalf("covered receipt was accepted or replayed: err=%v taps=%v", err, phone.taps)
	}
}

func TestUnverifiedNavigationStillHonorsSystemPrompt(t *testing.T) {
	nav, j := newNavigationTest(t, protocol.Android, "帮助中心")
	phone := &documentPhone{navigationPhone: nav}
	open := step("open-document", "tap")
	open.Purpose, open.TimeoutMs = "navigation", 15
	open.After = &protocol.Locator{Using: "id", Value: "document-heading"}
	j.Assignment.Job.Steps = []protocol.Step{open}
	j.PendingStep, j.PendingTapProof = open.ID, true
	phone.alert = &Alert{Kind: "permission", Text: "是否允许访问麦克风？"}
	proved, err := (Executor{Store: recoveryStore(t)}).recheckPendingTap(t.Context(), phone, &j)
	var challenge *HumanChallenge
	if proved || !errors.As(err, &challenge) || challenge.Kind != "permission" || len(phone.taps) != 0 {
		t.Fatalf("expected the permission prompt to pause navigation: proved=%v err=%v taps=%v", proved, err, phone.taps)
	}
}

func TestInterruptedReceiptAfterReconnectNeverResubmits(t *testing.T) {
	for _, present := range []bool{true, false} {
		phone, j := newNavigationTest(t, protocol.IOS, "记录详情")
		submit := step("submit-form", "tap")
		receipt := protocol.Locator{Using: "id", Value: "submission-receipt"}
		submit.After, submit.TimeoutMs = &receipt, 20
		j.Assignment.Job.Steps = []protocol.Step{submit}
		phone.state[submit.ID] = "提交"
		phone.tap = func(context.Context, string) error {
			if present {
				phone.state[receipt.Value] = "已收到"
			}
			return ErrDeviceDisconnected
		}
		e := Executor{Store: recoveryStore(t)}
		result, err := e.Execute(t.Context(), phone, &j)
		if result != nil || !errors.Is(err, ErrDeviceDisconnected) {
			t.Fatal(result, err)
		}
		saved, err := e.Store.Load()
		if err != nil || len(saved) != 1 || !saved[0].PendingTapProof {
			t.Fatal(saved, err)
		}
		reads := 0
		p := evidencePhone{navigationPhone: phone, read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
			if l != receipt {
				t.Fatalf("replayed original input: %+v", l)
			}
			reads++
			if reads == 1 {
				return nil, io.ErrUnexpectedEOF
			}
			return phone.Find(ctx, l)
		}}
		result, err = e.Execute(t.Context(), p, &saved[0])
		want := "needs-review"
		if present {
			want = "passed"
		}
		if err != nil || result == nil || result.Verdict != want || reads != 2 || len(p.taps) != 1 {
			t.Fatalf("receipt=%t result=%+v err=%v reads=%d taps=%v", present, result, err, reads, p.taps)
		}
	}
}

func assertTiming(t *testing.T, j *Journal, want string) {
	t.Helper()
	for _, ev := range j.Events {
		if ev.Kind == "recovery" && strings.Contains(ev.Message, want) {
			return
		}
	}
	t.Fatalf("missing read timings %q", want)
}

type intermittentAssertionPhone struct {
	*navigationPhone
	reads int
}

func (p *intermittentAssertionPhone) ReadAssertion(ctx context.Context, l protocol.Locator) ([]Element, error) {
	p.reads++
	switch p.reads {
	case 1:
		return nil, errMissing
	case 2:
		return nil, context.DeadlineExceeded
	}
	if err := wait(ctx, 2500*time.Millisecond); err != nil {
		return nil, err
	}
	return []Element{{Ref: "ready", Visible: true, Text: "我的录音"}}, nil
}

func TestSameSceneTimeoutThenSlowReady(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		nav, j := newNavigationTest(t, protocol.Android, "录音列表")
		j.Assignment.Job.Steps[0].TimeoutMs = 8000
		phone := &intermittentAssertionPhone{navigationPhone: nav}
		calls := 0
		e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			calls++
			return protocol.VisionAssessment{Decision: "wait"}, nil
		}}
		result, err := e.Execute(t.Context(), phone, &j)
		if err != nil || result == nil || result.Verdict != "passed" || calls != 1 || phone.reads != 3 || len(phone.taps) != 0 {
			t.Fatalf("result=%+v err=%v calls=%d reads=%d taps=%v", result, err, calls, phone.reads, phone.taps)
		}
	})
}

type slowMarkerPhone struct {
	externalTestPhone
	frames int
}

func (p *slowMarkerPhone) StateMarkerFrame(ctx context.Context, locators []protocol.Locator) ([][]Element, error) {
	p.frames++
	if err := wait(ctx, 3*time.Second); err != nil {
		return nil, err
	}
	var frame [][]Element
	for _, l := range locators {
		found, err := p.Find(ctx, l)
		if err != nil {
			return nil, err
		}
		frame = append(frame, found)
	}
	return frame, nil
}

func TestSlowHumanResultGetsTwoIndependentReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		j := externallyObservableCase()
		j.Assignment.Job.Steps = j.Assignment.Job.Steps[:2]
		j.Assignment.Job.Steps[1].TimeoutMs = 5000
		j.Checkpoint = 1
		j.Events = []protocol.Event{{Sequence: 1, Kind: "step", StepID: "verify", Message: "Step completed."}}
		j.ExternalBaseline = &externalBaseline{RunID: j.Assignment.Job.RunID, Hardware: j.Assignment.HardwareHash, WaitStep: "verify", Missing: []string{"avatar"}}
		p := &slowMarkerPhone{}
		p.foreground = fixtureApp
		p.state = map[string]string{"screen_profile": "", "avatar_saved": ""}
		result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
		if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 2 || len(p.taps) != 0 || p.frames != 2 {
			t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v frames=%d", result, err, j.Checkpoint, p.taps, p.frames)
		}
		assertTiming(t, &j, "人工后首次读取 3000ms · 人工后再次读取 3000ms")
	})
}

type slowReceiptPhone struct {
	recoverySession
	overlays int
}

func (p *slowReceiptPhone) CurrentAlert(ctx context.Context) (*Alert, error) {
	p.overlays++
	return nil, wait(ctx, 2*time.Second)
}

func (p *slowReceiptPhone) Find(ctx context.Context, l protocol.Locator) ([]Element, error) {
	if err := wait(ctx, 2*time.Second); err != nil {
		return nil, err
	}
	return p.simulatedSession.Find(ctx, l)
}

func TestSlowPendingProofAndOverlayReadsCanResume(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		st := step("submit", "tap")
		st.TimeoutMs = 5000
		st.After = &protocol.Locator{Using: "id", Value: "receipt"}
		j := journal(st)
		j.PendingStep = st.ID
		j.PendingTapProof = true
		p := &slowReceiptPhone{}
		p.foreground = fixtureApp
		p.state = map[string]string{"receipt": ""}
		result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), p, &j)
		if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 1 || p.overlays != 2 || len(p.taps) != 0 {
			t.Fatalf("result=%+v err=%v checkpoint=%d overlays=%d taps=%v", result, err, j.Checkpoint, p.overlays, p.taps)
		}
		assertTiming(t, &j, "读取前检查弹窗 2000ms · 点击结果读取 2000ms · 读取后检查弹窗 2000ms")
	})
}

type scopedEvidencePhone struct{ evidencePhone }

func (p scopedEvidencePhone) ReadAssertion(ctx context.Context, l protocol.Locator) ([]Element, error) {
	return p.Find(ctx, l)
}

func TestAssertionPollLeavesRoomForACompleteRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const readTime = 3500 * time.Millisecond
		const window = 12 * time.Second
		started := time.Now()
		read, cancel := context.WithTimeout(t.Context(), window)
		defer cancel()
		reads := 0
		_, err := pollProof(read, func() (*Element, error) {
			reads++
			return nil, wait(read, readTime)
		})
		if err != errMissing || reads != 3 || time.Since(started) != window {
			t.Fatalf("err=%v reads=%d elapsed=%v", err, reads, time.Since(started))
		}
	})
}

func TestAssertionPollKeepsAnIndependentReadDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started := time.Now()
		window, stop := context.WithTimeout(t.Context(), time.Second)
		defer stop()
		read, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		reads := 0
		match, err := pollProofWhile(read, window, func() (*Element, error) {
			reads++
			if err := wait(read, 600*time.Millisecond); err != nil || reads == 1 {
				return nil, err
			}
			return &Element{Ref: "ready", Visible: true}, nil
		})
		if err != nil || match == nil || reads != 2 || time.Since(started) != 1450*time.Millisecond {
			t.Fatalf("match=%+v err=%v reads=%d elapsed=%v", match, err, reads, time.Since(started))
		}
	})
}

func TestSlowPageReadFinishesWithinLocalRecovery(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		for _, scenario := range []struct {
			name     string
			readTime time.Duration
			visible  bool
			verdict  string
			elapsed  time.Duration
		}{
			{"ready", 8 * time.Second, true, "passed", 13 * time.Second},
			{"readable but missing", 8 * time.Second, false, "failed", 13 * time.Second},
			{"stalled", time.Minute, false, "blocked", 25 * time.Second},
		} {
			t.Run(platform+"/"+scenario.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					nav, j := newNavigationTest(t, platform, "列表")
					check := &j.Assignment.Job.Steps[0]
					check.TimeoutMs = 5000
					reads := 0
					p := evidencePhone{navigationPhone: nav, read: func(ctx context.Context, target protocol.Locator) ([]Element, error) {
						if target != check.Target {
							t.Fatalf("changed target: %+v", target)
						}
						reads++
						if err := wait(ctx, scenario.readTime); err != nil {
							return nil, err
						}
						if !scenario.visible {
							return nil, nil
						}
						return []Element{{Visible: true, Text: *check.ExpectedText}}, nil
					}}
					var session Session = p
					if platform == protocol.Android {
						session = scopedEvidencePhone{p}
					}
					begin := time.Now()
					result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), session, &j)
					if err != nil || result == nil || result.Verdict != scenario.verdict || reads != 2 || time.Since(begin) != scenario.elapsed || len(nav.taps) != 0 {
						t.Fatalf("result=%+v err=%v reads=%d elapsed=%v taps=%v", result, err, reads, time.Since(begin), nav.taps)
					}
				})
			})
		}
	}
}

func TestCancelDuringSlowRecoveryLeavesStepResumable(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		phone, j := newNavigationTest(t, protocol.IOS, "列表")
		j.Assignment.Job.Steps[0].TimeoutMs = 5000
		reads := 0
		p := evidencePhone{navigationPhone: phone, read: func(read context.Context, l protocol.Locator) ([]Element, error) {
			reads++
			<-read.Done()
			return nil, read.Err()
		}}
		ctx, stop := context.WithCancel(t.Context())
		defer stop()
		time.AfterFunc(7*time.Second, stop)
		start := time.Now()
		result, err := (Executor{Store: recoveryStore(t)}).Execute(ctx, p, &j)
		if err != nil || result != nil || j.Checkpoint != 0 || reads != 2 || len(phone.taps) != 0 || time.Since(start) != 7*time.Second {
			t.Fatalf("result=%+v err=%v checkpoint=%d reads=%d taps=%v elapsed=%v", result, err, j.Checkpoint, reads, phone.taps, time.Since(start))
		}
	})
}
