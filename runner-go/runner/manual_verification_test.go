package runner

import (
	"context"
	"io"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type manualVerificationPhone struct {
	evidencePhone
	locked bool
}

func (p *manualVerificationPhone) IsLocked(context.Context) (bool, error) { return p.locked, nil }

func TestManualVerificationContinuesOriginalTapOnlyAfterOperatorConfirmation(t *testing.T) {
	for _, decision := range []string{"confirmed", "blocked", "recheck"} {
		t.Run(decision, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				main, j := newNavigationTest(t, protocol.Android, "首页")
				click, next := step("focus", "tap"), step("continue", "assertVisible")
				click.TimeoutMs = 10
				click.After = &protocol.Locator{Using: "id", Value: "focused"}
				click.ManualVerification = "请确认光标位于正文。"
				j.Assignment.Job.Steps = []protocol.Step{click, next}
				main.state[click.ID], main.state[next.ID] = "正文", "编辑器"
				p := &manualVerificationPhone{evidencePhone: evidencePhone{
					navigationPhone: main,
					read: func(ctx context.Context, l protocol.Locator) ([]Element, error) {
						if l == *click.After {
							return nil, nil
						}
						return main.Find(ctx, l)
					},
				}}
				e := Executor{Store: recoveryStore(t)}
				modes := []string{}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				e.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
					modes = append(modes, mode)
					h, now := challengeReceipt(&j, mode)
					if len(main.taps) != 1 || j.HandoffChallenge != "manual-verification" || j.Checkpoint != 0 {
						t.Fatalf("handoff did not protect the original click: %+v", j)
					}
					switch len(modes) {
					case 1:
						// On the first poll nobody has confirmed.
						return h, now, nil
					case 2:
						p.locked = decision == "confirmed"
					case 3:
						p.locked = false
						if decision == "recheck" {
							cancel()
						}
					}
					h.Reply = &protocol.HandoffReply{Decision: decision, Source: "admin"}
					if mode == "expire" {
						h.State = "blocked"
					}
					if p.locked && mode == "observe" {
						t.Fatal("Runner continued while the phone was locked")
					}
					return h, now, nil
				}
				result, err := e.Execute(ctx, p, &j)
				if err != nil || len(main.taps) != 1 || (j.Checkpoint == 2) != (decision == "confirmed") {
					t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v modes=%v", result, err, j.Checkpoint, main.taps, modes)
				}
				if decision == "confirmed" {
					if result.Verdict != "passed" || j.Events[len(j.Events)-2].CompletionSource != "operator-confirmed" {
						t.Fatalf("missing operator receipt: %+v", j.Events)
					}
				} else if decision == "blocked" && len(modes) != 3 {
					t.Fatalf("blocked decision did not close the request: %v", modes)
				}
			})
		})
	}
}

func TestManualVerificationUsesConfirmedRequestAfterRunnerRestarts(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "首页")
	click := step("focus", "tap")
	click.After = &protocol.Locator{Using: "id", Value: "focused"}
	click.ManualVerification = "确认正文有光标"
	j.Assignment.Job.Steps = []protocol.Step{click}
	j.PendingStep, j.PendingTapProof = click.ID, true
	j.HandoffChallenge, j.HandoffID = manualVerificationKind, "6fa3159b-7624-4727-bdab-20cbf1900474"
	j.HandoffUntil = time.Now().Add(time.Minute).UnixMilli()
	phone.taps = []string{"focus"}
	e := Executor{Store: recoveryStore(t)}
	if err := e.Store.Save(&j); err != nil {
		t.Fatal(err)
	}
	current, err := e.Store.Load()
	if err != nil || len(current) != 1 {
		t.Fatal(current, err)
	}
	saved := &current[0]
	e.Handoff = func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
		if mode != "open" {
			t.Fatal("attempted to create another confirmation or observation", mode)
		}
		h, now := challengeReceipt(saved, mode)
		h.State, h.Reply = "completed", &protocol.HandoffReply{Decision: "confirmed", Source: "admin"}
		return h, now, nil
	}
	p := &manualVerificationPhone{evidencePhone: evidencePhone{navigationPhone: phone}}
	result, err := e.Execute(t.Context(), p, saved)
	if err != nil || result == nil || result.Verdict != "passed" || len(phone.taps) != 1 || saved.Checkpoint != 1 {
		t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v", result, err, saved.Checkpoint, phone.taps)
	}
}

func TestManualTapSharesOneObservationWindow(t *testing.T) {
	for _, tc := range []struct {
		platform       string
		target, result string
		readRecovers   bool
	}{
		{protocol.Android, "筛选", "仅显示收藏", false},
		{protocol.IOS, "帮助", "使用说明", false},
		{protocol.Android, "预览", "预览页", true},
	} {
		t.Run(tc.target, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				phone, j := newNavigationTest(t, tc.platform, tc.target)
				click := step(tc.target, "tap")
				click.TimeoutMs = 1000
				click.After = &protocol.Locator{Using: "id", Value: "result"}
				click.ManualVerification = "请确认页面显示" + tc.result
				j.Assignment.Job.Steps = []protocol.Step{click}
				phone.state[click.ID] = tc.target
				var tapped time.Time
				phone.tap = func(ctx context.Context, _ string) error {
					if err := wait(ctx, 750*time.Millisecond); err != nil {
						return err
					}
					tapped = time.Now()
					return nil
				}
				p := &manualVerificationPhone{evidencePhone: evidencePhone{navigationPhone: phone}}
				if tc.readRecovers {
					reads := 0
					p.read = func(ctx context.Context, l protocol.Locator) ([]Element, error) {
						if l != *click.After || tapped.IsZero() {
							return phone.Find(ctx, l)
						}
						if err := wait(ctx, 400*time.Millisecond); err != nil {
							return nil, err
						}
						reads++
						if reads == 1 {
							return nil, io.ErrUnexpectedEOF
						}
						return []Element{{Ref: "result", Visible: true, Text: tc.result}}, nil
					}
				}
				e := Executor{Store: recoveryStore(t)}
				opened := false
				e.Handoff = func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
					if !opened {
						opened = true
						if elapsed := time.Since(tapped); elapsed != time.Second {
							t.Fatalf("handoff opened %v after the tap, want one 1s result window", elapsed)
						}
					}
					h, now := challengeReceipt(&j, mode)
					h.Reply = &protocol.HandoffReply{Decision: "confirmed", Source: "admin"}
					return h, now, nil
				}
				result, err := e.Execute(t.Context(), p, &j)
				if err != nil || opened == tc.readRecovers || result == nil || result.Verdict != "passed" || len(phone.taps) != 1 {
					t.Fatalf("opened=%t result=%+v err=%v taps=%v", opened, result, err, phone.taps)
				}
			})
		})
	}
}
