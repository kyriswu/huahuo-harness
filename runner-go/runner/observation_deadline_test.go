package runner

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func TestInterruptedPageReadRecoversBeforeVision(t *testing.T) {
	for _, tc := range []struct {
		page, platform string
		target         protocol.Locator
		fault          error
	}{
		{"录音列表", protocol.Android, protocol.Locator{Using: "xpath", Value: "(//android.widget.TextView)[2]"}, ErrUIUnavailable},
		{"资料表单", protocol.IOS, protocol.Locator{Using: "accessibility id", Value: "profile-status"}, io.ErrUnexpectedEOF},
		{"订单详情", protocol.IOS, protocol.Locator{Using: "-ios predicate string", Value: `name == "order-status"`}, context.DeadlineExceeded},
	} {
		t.Run(tc.page, func(t *testing.T) {
			phone, j := newNavigationTest(t, tc.platform, "帮助中心")
			j.Assignment.Job.CaseID = "read-page"
			check := &j.Assignment.Job.Steps[0]
			check.ID, check.Target, check.ExpectedText = "check-page", tc.target, &tc.page
			reads := 0
			p := evidencePhone{navigationPhone: phone, read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
				if l != tc.target || ctx.Err() != nil {
					t.Fatalf("wrong recheck: target=%+v err=%v", l, ctx.Err())
				}
				reads++
				if reads == 1 {
					return nil, tc.fault
				}
				return []Element{{Visible: true, Text: tc.page}}, nil
			}}
			phone.screenshot = func() ([]byte, error) {
				t.Fatal("requested a screenshot before the local reader recovered")
				return nil, nil
			}
			e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
				t.Fatal("unexpected visual decision")
				return protocol.VisionAssessment{}, nil
			}}
			result, err := e.Execute(t.Context(), p, &j)
			if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 1 || reads != 2 || len(p.taps) != 0 {
				t.Fatalf("result=%+v err=%v checkpoint=%d reads=%d taps=%v", result, err, j.Checkpoint, reads, p.taps)
			}
		})
	}
}

func TestInconclusiveLocalRecheckKeepsVisualFallback(t *testing.T) {
	for _, stillUnreadable := range []bool{false, true} {
		phone, j := newNavigationTest(t, protocol.Android, "设备列表")
		title := "已配对设备"
		check := step("device-list-title", "assertText")
		check.ExpectedText, check.TimeoutMs = &title, 10
		j.Assignment.Job.Steps = []protocol.Step{check}
		j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1, NavigationLabels: []string{"设备列表"}}
		reads, calls := 0, 0
		p := evidencePhone{navigationPhone: phone, read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
			if l == check.Target {
				reads++
				if reads == 1 || stillUnreadable {
					return nil, ErrUIUnavailable
				}
			}
			return phone.Find(ctx, l)
		}}
		phone.tap = func(context.Context, string) error {
			phone.state[check.Target.Value] = title
			return nil
		}
		e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, req protocol.VisionRequest) (protocol.VisionAssessment, error) {
			calls++
			if reads != 2 || req.Round != 1 {
				t.Fatalf("vision called after %d original reads at round %d", reads, req.Round)
			}
			if stillUnreadable {
				return protocol.VisionAssessment{Decision: "report"}, nil
			}
			return protocol.VisionAssessment{Decision: "navigate", TargetText: "设备列表"}, nil
		}}
		want, wantTaps := "passed", 1
		if stillUnreadable {
			want, wantTaps = "blocked", 0
		}
		result, err := e.Execute(t.Context(), p, &j)
		if err != nil || result == nil || result.Verdict != want || calls != 1 || len(phone.taps) != wantTaps {
			t.Fatalf("unreadable=%t result=%+v err=%v calls=%d taps=%v", stillUnreadable, result, err, calls, phone.taps)
		}
	}
}

func TestSessionLossWithReadTimeoutReturnsToReconnection(t *testing.T) {
	for _, lost := range []error{ErrSessionLost, ErrDeviceDisconnected} {
		phone, j := newNavigationTest(t, protocol.Android, "帮助中心")
		reads := 0
		p := evidencePhone{navigationPhone: phone, read: func(context.Context, protocol.Locator) ([]Element, error) {
			reads++
			return nil, errors.Join(lost, context.DeadlineExceeded)
		}}
		e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			t.Fatal("requested vision for a lost connection")
			return protocol.VisionAssessment{}, nil
		}}
		result, err := e.Execute(t.Context(), p, &j)
		if result != nil || !errors.Is(err, lost) || reads != 1 || j.Checkpoint != 0 || len(phone.taps) != 0 {
			t.Fatalf("lost=%v result=%+v err=%v reads=%d checkpoint=%d taps=%v", lost, result, err, reads, j.Checkpoint, phone.taps)
		}
	}
}

func TestInterruptedReadOfExpectedMembershipPrompt(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.IOS, "会员中心")
	phone.alert = &Alert{Text: "请开通会员", Buttons: []string{"去开通", "稍后"}}
	check := step("membership-offer", "assertText")
	check.ExpectedText = &phone.alert.Text
	j.Assignment.Job.Steps = []protocol.Step{check}
	reads := 0
	p := evidencePhone{navigationPhone: phone, read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
		reads++
		if reads == 1 {
			return nil, io.ErrUnexpectedEOF
		}
		return []Element{{Visible: true, Text: "请开通会员"}}, nil
	}}
	e := Executor{Store: recoveryStore(t)}
	result, err := e.Execute(t.Context(), p, &j)
	if err != nil || result == nil || result.Verdict != "passed" || reads != 2 || p.clicks != 0 || len(p.taps) != 0 {
		t.Fatalf("result=%+v err=%v reads=%d dialogClicks=%d taps=%v", result, err, reads, p.clicks, p.taps)
	}
}

type timedObservationPhone struct {
	simulatedSession
	probe func(context.Context) error
}

func (p timedObservationPhone) Find(ctx context.Context, l protocol.Locator) ([]Element, error) {
	return nil, p.probe(ctx)
}
func TestCompletedNegativeProbeAndExpiredReadGiveDifferentVerdicts(t *testing.T) {
	for _, tc := range []struct {
		name  string
		probe func(context.Context) error
		want  error
	}{
		{"completed negative", func(context.Context) error { return nil }, errMissing},
		{"deadline during read", func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }, context.DeadlineExceeded},
		{"unreadable tree", func(context.Context) error { return ErrUIUnavailable }, ErrUIUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
			defer cancel()
			_, err := waitProof(ctx, &timedObservationPhone{probe: tc.probe}, fixtureApp, step("result", "assertVisible").Target, nil, true)
			if !errors.Is(err, tc.want) {
				t.Fatal(err, tc.want)
			}
		})
	}
}

type scriptedAssertionPhone struct {
	simulatedSession
	read func() ([]Element, error)
}

func (p *scriptedAssertionPhone) ReadAssertion(context.Context, protocol.Locator) ([]Element, error) {
	return p.read()
}

func TestAssertionsReadAgainOnRetryAndNextStep(t *testing.T) {
	first, second := step("first", "assertText"), step("second", "assertText")
	want := "ready"
	first.ExpectedText, second.ExpectedText = &want, &want
	first.TimeoutMs, second.TimeoutMs = 1000, 25
	second.Target = first.Target
	j := journal(first, second)
	reads := 0
	phone := &scriptedAssertionPhone{read: func() ([]Element, error) {
		reads++
		value := "waiting"
		if reads == 2 {
			value = "ready"
		}
		return []Element{{Visible: true, Text: value}}, nil
	}}
	result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), phone, &j)
	if err != nil || result == nil || result.Verdict != "failed" || result.StepID != second.ID || reads != 3 || j.Checkpoint != 1 {
		t.Fatalf("unexpected result %+v, err %v, reads %d, checkpoint %d", result, err, reads, j.Checkpoint)
	}
}
