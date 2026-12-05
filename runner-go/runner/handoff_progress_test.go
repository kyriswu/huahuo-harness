package runner

import (
	"bytes"
	"context"
	"image"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type progressPhone struct {
	explicitHandoffPhone
	layout    HandoffLayout
	dynamic   bool
	alternate bool
}

func (p *progressPhone) HandoffLayout(context.Context, []string, string) (*HandoffLayout, error) {
	frame := p.layout
	if p.dynamic {
		p.alternate = !p.alternate
		if p.alternate {
			frame.Marks = append(append([]string(nil), frame.Marks...), "transient-badge")
		}
	}
	return &frame, nil
}

type progressDocument struct {
	progressPhone
	moves int
}

func (p *progressDocument) DocumentViewport(context.Context, string, string) (DocumentViewport, error) {
	return DocumentViewport{Area: image.Rect(20, 80, 300, 600), Identity: "guide", AtStart: p.moves == 0, AtEnd: p.moves >= 2}, nil
}
func (p *progressDocument) ScrollDocument(context.Context, image.Rectangle, bool) error {
	p.moves++
	return nil
}

func TestHandoffSearchesOnlyApprovedDocumentWhileRequestStillOpen(t *testing.T) {
	h := step("doc", "handoff")
	h.Target = protocol.Locator{Using: "accessibility id", Value: "文末"}
	j := journal(h)
	p := &progressDocument{}
	p.foreground = fixtureApp
	m := handoffProgress{}
	open := func() bool { return true }
	if m.scrollDocument(t.Context(), p, &j, h, open) {
		t.Fatal("scrolled without approved document")
	}
	j.Assignment.Job.PublicDocumentScreenshot = &protocol.DocumentScreenshotRequest{StartText: "开头", EndText: "文末"}
	if m.scrollDocument(t.Context(), p, &j, h, func() bool { return false }) {
		t.Fatal("scrolled closed request")
	}
	for range 2 {
		if !m.scrollDocument(t.Context(), p, &j, h, open) {
			t.Fatal("missing verified scroll")
		}
	}
	if m.scrollDocument(t.Context(), p, &j, h, open) || p.moves != 2 {
		t.Fatal("scrolled past end")
	}
}

func TestIdleHumanWaitWakesOnPhoneSignal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := step("proof", "handoff")
		h.WaitMs = 90000
		j := journal(h)
		p := &progressPhone{}
		p.foreground = fixtureApp
		p.state = map[string]string{}
		p.layout = HandoffLayout{Marks: []string{"field", "button"}, InProgress: true}
		wakes := make(chan struct{}, 1)
		start := time.Now()
		fired := false
		ex := Executor{Store: recoveryStore(t), ScreenChanged: wakes, Handoff: func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
			if mode == "open" && !fired && time.Since(start) >= 40*time.Second {
				fired = true
				p.state["proof"] = "done"
				wakes <- struct{}{}
			}
			r, now := challengeReceipt(&j, mode)
			return r, now, nil
		}}
		result, err := ex.Execute(t.Context(), p, &j)
		if err != nil || result == nil || result.Verdict != "passed" || time.Since(start) > 41*time.Second || len(p.finds) > 12 {
			t.Fatal(result, err, len(p.finds), time.Since(start))
		}
	})
}

func TestChangedHandoffRechecksOriginalCondition(t *testing.T) {
	for _, tc := range []struct {
		name string
		done time.Duration
		edit bool
		want string
	}{
		{"instant", 0, false, "passed"}, {"late receipt", 32 * time.Second, false, "passed"},
		{"different destination", -1, false, "inconclusive"}, {"intermediate form", 55 * time.Second, true, "passed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h := step("finish", "handoff")
				h.CompletionDescription = "显示设备信息"
				h.WaitMs = 90000
				next := step("next", "tap")
				next.After = &protocol.Locator{Using: "id", Value: "details"}
				independent := step("version", "assertVisible")
				j := journal(h, independent, next)
				phone := &progressPhone{dynamic: tc.want == "inconclusive"}
				phone.foreground = fixtureApp
				fullImage := fixturePNG(t)
				phone.screenshot = func() ([]byte, error) { return fullImage, nil }
				phone.state = map[string]string{"next": "go", "version": "Fixture A"}
				phone.tap = func(context.Context, string) error { phone.state["details"] = "ok"; return nil }
				phone.layout = HandoffLayout{Marks: []string{"form", "send"}, InProgress: true}
				var start time.Time
				var opens, observes int
				ex := Executor{Screenshots: true, Store: recoveryStore(t), Handoff: func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
					h, now := challengeReceipt(&j, mode)
					if mode == "observe" {
						observes++
					}
					if mode == "open" {
						opens++
						if start.IsZero() {
							start = time.Now()
							phone.layout = HandoffLayout{Marks: []string{"details", "catalog"}, InProgress: tc.edit}
						}
						if tc.done >= 0 && time.Since(start) >= tc.done {
							phone.state["finish"] = "ok"
						}
					}
					return h, now, nil
				}}
				result, err := ex.Execute(t.Context(), phone, &j)
				if err != nil || result == nil || result.Verdict != tc.want || opens == 0 {
					t.Fatalf("result=%+v err=%v opens=%d", result, err, opens)
				}
				if tc.want == "inconclusive" {
					if !bytes.Equal(result.Screenshot, fullImage) {
						t.Fatal("expected the whole in-app image in the report")
					}
					var later bool
					for _, ev := range j.Events {
						if ev.StepID == h.ID && strings.Contains(ev.Message, "「version」") {
							later = true
						}
					}
					if !later {
						t.Fatal("missing independent observation", j.Events)
					}
					if observes > 0 || len(phone.taps) > 0 || j.Checkpoint != 0 || !strings.Contains(result.Message, h.CompletionDescription) || time.Since(start) < 45*time.Second || time.Since(start) > 53*time.Second {
						t.Fatal(result, j.Checkpoint, phone.taps, time.Since(start))
					}
				} else if observes != 1 || len(phone.taps) != 1 || time.Since(start) > tc.done+16*time.Second {
					t.Fatal("receipt did not immediately resume", observes, phone.taps, time.Since(start))
				}
			})
		})
	}
}

func TestOperatorRecheckKeepsSelectionHandoffOpen(t *testing.T) {
	for _, confirmSelection := range []bool{true, false} {
		name := "wait until original deadline"
		if confirmSelection {
			name = "late selection resumes and adds once"
		}
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				selectPhoto := step("selection", "handoff")
				selectPhoto.WaitMs = 90_000
				selectPhoto.CompletionDescription = "已选一张照片"
				add := step("add", "tap")
				add.After = &protocol.Locator{Using: "id", Value: "detail"}
				j := journal(selectPhoto, add)
				phone := &progressPhone{}
				phone.foreground = fixtureApp
				phone.state = map[string]string{"add": "添加"}
				phone.layout = HandoffLayout{Marks: []string{"album", "zero-selected"}}
				phone.tap = func(context.Context, string) error {
					phone.state["detail"] = "图片笔记"
					return nil
				}
				start := time.Now()
				var expiresAt int64
				observes := 0
				ex := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
					if stepID != "selection" || j.Checkpoint != 0 {
						t.Fatalf("handoff moved before selection was verified: %s at %d", stepID, j.Checkpoint)
					}
					h, now := challengeReceipt(&j, mode)
					if expiresAt == 0 {
						expiresAt = h.ExpiresAt
					}
					if h.ExpiresAt != expiresAt {
						t.Fatal("recheck changed the original deadline")
					}
					elapsed := time.Since(start)
					if elapsed >= 5*time.Second {
						h.RecheckRevision = 1
					}
					if elapsed >= 40*time.Second {
						phone.layout.Marks = []string{"album", "zero-selected", "scroll-indicator"}
					}
					if confirmSelection && elapsed >= 65*time.Second {
						phone.state["selection"] = "已选一张照片"
					}
					if mode == "observe" {
						observes++
						if j.HandoffID != h.RequestID || !confirmSelection || elapsed < 65*time.Second {
							t.Fatal("completion was reported before a valid selection")
						}
					}
					return h, now, nil
				}}
				result, err := ex.Execute(t.Context(), phone, &j)
				if err != nil || result == nil {
					t.Fatalf("result=%+v err=%v", result, err)
				}
				if confirmSelection {
					if result.Verdict != "passed" || j.Checkpoint != 2 || observes != 1 || len(phone.taps) != 1 {
						t.Fatalf("result=%+v checkpoint=%d observes=%d taps=%v", result, j.Checkpoint, observes, phone.taps)
					}
				} else if result.Verdict != "blocked" || time.Since(start) < 90*time.Second || observes != 0 || len(phone.taps) != 0 {
					t.Fatalf("result=%+v elapsed=%s observes=%d taps=%v", result, time.Since(start), observes, phone.taps)
				}
			})
		})
	}
}
