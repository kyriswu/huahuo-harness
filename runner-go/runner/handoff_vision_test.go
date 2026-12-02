package runner

import (
	"bytes"
	"context"
	"huahuo.dev/harness/runner/protocol"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type publicFixturePage struct {
	recoverySession
	screen      *HandoffPage
	locked      bool
	shots       int
	raw         []byte
	postCapture func()
}

func (p *publicFixturePage) HandoffPage(context.Context, []string) (*HandoffPage, error) {
	return p.screen, nil
}
func (p *publicFixturePage) IsLocked(context.Context) (bool, error) { return p.locked, nil }
func (p *publicFixturePage) Screenshot(context.Context) ([]byte, error) {
	p.shots++
	if p.postCapture != nil {
		p.postCapture()
	}
	return p.raw, nil
}
func pageFixture(t *testing.T) (*publicFixturePage, Journal) {
	t.Helper()
	mark := step("done", "handoff")
	mark.Prompt = "请核对实物标识"
	mark.WaitMs = 30000
	j := journal(mark, step("tail", "assertVisible"))
	j.Assignment.Job.Recovery.MaxAttempts = 3
	j.Assignment.Job.Recovery.NavigationLabels = []string{"设备列表"}
	j.HandoffUntil = time.Now().Add(30 * time.Second).UnixMilli()
	j.HandoffID = "48ffab92-3662-454f-b0f0-72135afb4a6a"
	page := &HandoffPage{Width: 200, Height: 200, Labels: []HandoffPageLabel{{Text: "设备列表", Bounds: image.Rect(10, 25, 70, 36)}}}
	raw := image.NewRGBA(image.Rect(0, 0, 200, 200))
	draw.Draw(raw, raw.Bounds(), image.NewUniform(color.Black), image.Point{}, draw.Src)
	var out bytes.Buffer
	if err := png.Encode(&out, raw); err != nil {
		t.Fatal(err)
	}
	p := &publicFixturePage{recoverySession: recoverySession{foreground: fixtureApp}, screen: page, raw: out.Bytes()}
	p.state = map[string]string{handoffNavLocator(protocol.Android, "设备列表").Value: "设备列表", "tail": "下一个步骤"}
	return p, j
}

func TestWaitingUsesExistingRequestAndMaskedViewBeforeNavigatingExactlyOnce(t *testing.T) {
	p, j := pageFixture(t)
	id := j.HandoffID
	deadline := j.HandoffUntil
	nav := handoffNavLocator(protocol.Android, "设备列表").Value
	var calls int
	e := Executor{Store: recoveryStore(t), HandoffVision: func(ctx context.Context, req protocol.HandoffVisionRequest) (protocol.VisionAssessment, error) {
		calls++
		if req.ScreenScope != "target-app-safe" || req.RequestID != id || req.DeviceID != j.Assignment.HardwareHash || req.StepID != "done" || !reflect.DeepEqual(req.NavigationLabels, []string{"设备列表"}) {
			t.Fatal(req.RequestID, req.NavigationLabels)
		}
		img, err := png.Decode(bytes.NewReader(req.Screenshot))
		if err != nil {
			t.Fatal(err)
		}
		r, _, _, _ := img.At(0, 0).RGBA()
		label, _, _, _ := img.At(19, 30).RGBA()
		if r != 65535 || label != 0 {
			t.Fatal("unexpected pixels outside the public labels", r, label)
		}
		return protocol.VisionAssessment{Decision: "navigate", TargetText: "设备列表"}, nil
	}}
	p.tap = func(_ context.Context, ref string) error {
		if ref != nav {
			t.Fatal("business operation dispatched instead of approved navigation", ref)
		}
		saved, err := e.Store.Load()
		if err != nil || len(saved) != 1 || !saved[0].HandoffNavigation {
			t.Fatal("missing durable single-use intent", err)
		}
		p.state["done"] = "已核对"
		return nil
	}
	open := func(_ context.Context, step, mode string) (protocol.Handoff, int64, error) {
		now := time.Now().UnixMilli()
		if step != "done" {
			t.Fatal(step)
		}
		state := "waiting"
		if mode == "observe" {
			state = "completed"
		}
		return protocol.Handoff{RunID: j.Assignment.Job.RunID, CaseID: j.Assignment.Job.CaseID, DeviceID: j.Assignment.DeviceID, RequestID: id, StepID: step, State: state, ExpiresAt: deadline, RecheckRevision: 1}, now, nil
	}
	e.Handoff = open
	result, err := e.Execute(t.Context(), p, &j)
	if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 2 || calls != 1 || !reflect.DeepEqual(p.taps, []string{nav}) {
		t.Fatal(result, err, j.Checkpoint, p.taps, calls)
	}
}

func TestWaitingSkipsIdenticalPublicPageBeforeScreenshot(t *testing.T) {
	phone, j := pageFixture(t)
	j.HandoffUntil = time.Now().Add(time.Hour).UnixMilli()
	calls := 0
	e := Executor{Store: recoveryStore(t), HandoffVision: func(context.Context, protocol.HandoffVisionRequest) (protocol.VisionAssessment, error) {
		calls++
		return protocol.VisionAssessment{Decision: "wait"}, nil
	}}
	var review handoffReviewTimer
	start := time.Now()
	check := func(at time.Duration, force bool) {
		t.Helper()
		if review.due(start.Add(at), force) {
			if err := e.reviewHandoff(t.Context(), phone, &j, j.Assignment.Job.Steps[0], &review, nil); err != nil {
				t.Fatal(err)
			}
		}
	}
	for minute := 0; minute < 47; minute++ {
		check(time.Duration(minute)*time.Minute, minute == 0)
	}
	if phone.shots != 10 || calls != 1 {
		t.Fatalf("47 scheduled reviews: %d screenshots, %d model requests", phone.shots, calls)
	}
	// New public label geometry and new pixels must be seen before the periodic refresh.
	phone.screen.Labels[0].Bounds = image.Rect(70, 40, 115, 52)
	check(47*time.Minute, false)
	if phone.shots != 11 || calls != 2 {
		t.Fatalf("changed page: %d screenshots, %d model requests", phone.shots, calls)
	}
	check(47*time.Minute+time.Second, true)
	if phone.shots != 12 || calls != 2 {
		t.Fatalf("forced review: %d screenshots, %d model requests", phone.shots, calls)
	}
	// A control can change color without moving or changing its label.
	changed := image.NewRGBA(image.Rect(0, 0, 200, 200))
	draw.Draw(changed, changed.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	var raw bytes.Buffer
	if err := png.Encode(&raw, changed); err != nil {
		t.Fatal(err)
	}
	phone.raw = raw.Bytes()
	check(52*time.Minute+time.Second, false)
	if phone.shots != 13 || calls != 3 {
		t.Fatalf("pixel-only change: %d screenshots, %d model requests", phone.shots, calls)
	}
}

func TestWaitingDoesNotCaptureUnsafeScopeOrExecuteStaleAdvice(t *testing.T) {
	for _, state := range []string{"external", "locked", "opaque", "permission", "sensitive-step", "human-completed", "locked-during-model", "scope-lost-during-capture", "unknown-target", "stale-request", "new-feedback-after-model", "completed-while-verifying"} {
		t.Run(state, func(t *testing.T) {
			p, j := pageFixture(t)
			mark := j.Assignment.Job.Steps[0]
			switch state {
			case "external":
				p.foreground = "com.other.work"
			case "locked":
				p.locked = true
			case "opaque":
				p.screen = nil
			case "permission":
				p.alert = &Alert{Kind: "permission", Text: "请授权"}
			case "sensitive-step":
				mark.Prompt = "请在手机输入验证码"
			case "scope-lost-during-capture":
				p.postCapture = func() { p.foreground = "com.other.work" }
			}
			calls := 0
			e := Executor{Store: recoveryStore(t), HandoffVision: func(context.Context, protocol.HandoffVisionRequest) (protocol.VisionAssessment, error) {
				calls++
				label := "设备列表"
				switch state {
				case "locked-during-model":
					p.locked = true
				case "human-completed":
					p.state["done"] = "完成"
				case "unknown-target":
					label = "购买会员"
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: label}, nil
			}}
			checks := 0
			err := e.reviewHandoff(t.Context(), p, &j, mark, &handoffReviewTimer{}, func(context.Context) (bool, error) {
				checks++
				if checks == 2 && state == "completed-while-verifying" {
					p.state["done"] = "完成"
				}
				return state != "stale-request" && (state != "new-feedback-after-model" || checks == 1), nil
			})
			if err != nil || len(p.taps) != 0 || p.clicks != 0 || p.reopened {
				t.Fatal(err, p.taps, p.clicks, p.reopened)
			}
			noImage := state == "external" || state == "locked" || state == "opaque" || state == "permission" || state == "sensitive-step"
			if (noImage && p.shots != 0) || ((noImage || state == "scope-lost-during-capture") && calls != 0) {
				t.Fatal("exposed unsafe image", p.shots, calls)
			}
		})
	}
}

type eventHandoffPhone struct {
	simulatedSession
	watch *screenWatch
}

func (p *eventHandoffPhone) IsLocked(context.Context) (bool, error) {
	return p.watch.snapshot().Lock != "unlocked", nil
}
func TestPhoneUnlockEventWakesOriginalHandoffBeforeFallback(t *testing.T) {
	for _, name := range []string{"same-route", "reconnected"} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			_, d := versionFixture()
			source := &eventDevice{notify: make(chan func(), 1)}
			source.locked.Store(true)
			api := screenCloud{updates: make(chan protocol.ScreenUpdate, 4)}
			s := Service{Cloud: api, Drivers: map[string]Driver{d.Platform: source}, awakeStatus: &sync.Map{}}
			watches := map[string]*screenWatch{}
			s.watchScreens(ctx, watches, []protocol.Device{d}, nil)
			<-api.updates
			watch := watches[d.ID]
			<-watch.changed
			hint := <-source.notify
			p := &eventHandoffPhone{watch: watch, simulatedSession: simulatedSession{state: map[string]string{"proof": "完成"}}}
			mark := step("proof", "handoff")
			mark.Prompt = "请核对硬件"
			mark.WaitMs = 6000
			j := journal(mark)
			entered := make(chan struct{})
			var signal sync.Once
			e := Executor{Store: recoveryStore(t), ScreenChanged: watch.changed, Handoff: func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					signal.Do(func() { close(entered) })
				}
				return h, now, nil
			}}
			done := make(chan *protocol.Result, 1)
			errch := make(chan error, 1)
			go func() { res, err := e.Execute(ctx, p, &j); done <- res; errch <- err }()
			select {
			case <-entered:
			case <-time.After(2 * time.Second):
				t.Fatal("request absent")
			}
			start := time.Now()
			source.locked.Store(false)
			if name == "reconnected" {
				running := map[string]bool{d.ID: true}
				s.watchScreens(ctx, watches, nil, running)
				d.ConnectionID += "-new"
				s.watchScreens(ctx, watches, []protocol.Device{d}, running)
			} else {
				hint()
			}
			select {
			case res := <-done:
				if err := <-errch; err != nil || res == nil || res.Verdict != "passed" {
					t.Fatal(err, res)
				}
				t.Logf("device unlock to verified handoff: %s", time.Since(start))
			case <-time.After(850 * time.Millisecond):
				t.Fatal("handoff waited for its one-second timer instead of the native event")
			}
		})
	}
}

func TestHandoffVisualGuardsSensitiveInstructions(t *testing.T) {
	for _, txt := range strings.Split("点确认付款|请在手机输入验证码|通过 Face ID|本机登录|确认麦克风授权", "|") {
		if !sensitiveHandoffStep(protocol.Step{Prompt: txt}) {
			t.Fatal(txt)
		}
	}
}

type homeWaitPhone struct {
	*publicFixturePage
	restores int
}

func (p *homeWaitPhone) RememberHandoffApp(context.Context) {}
func (p *homeWaitPhone) RestoreHandoffFromHome(_ context.Context, reserve func() error) (bool, error) {
	if p.foreground != "com.example.launcher" || p.locked {
		return false, nil
	}
	if err := reserve(); err != nil {
		return false, err
	}
	p.restores++
	p.foreground = fixtureApp
	return true, nil
}

func TestWaitingCanReturnFromHomeForAnApprovedAppLocalRequest(t *testing.T) {
	for _, tc := range []struct {
		name, prompt  string
		allowed, want bool
	}{
		{"on Home", "请在花火首页轻点设备列表。", true, true},
		{"app switching expected", "请在花火打开设备列表并切换到相机", true, false},
		{"policy disabled", "请在花火首页轻点设备列表。", false, false},
		{"personal verification", "请在花火点击授权。", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, j := pageFixture(t)
			phone := &homeWaitPhone{publicFixturePage: p}
			j.Assignment.Job.Recovery.Reactivate = tc.allowed
			st := j.Assignment.Job.Steps[0]
			st.Prompt = tc.prompt
			j.Assignment.Job.Steps[0] = st
			originalID, until := j.HandoffID, j.HandoffUntil
			wakes := make(chan struct{}, 1)
			calls := 0
			e := Executor{Store: recoveryStore(t), ScreenChanged: wakes}
			e.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				if mode == "open" {
					calls++
					if calls == 1 {
						phone.foreground = "com.example.launcher"
					}
					if calls == 4 {
						if tc.want && phone.foreground != fixtureApp {
							t.Fatal("did not restore the existing app")
						}
						if !tc.want && phone.foreground == fixtureApp {
							t.Fatal("unexpected foregrounding")
						}
						// Real person returns and completes the original step.
						phone.foreground = fixtureApp
						phone.state["done"] = "已核对"
					}
					select {
					case wakes <- struct{}{}:
					default:
					}
				}
				state := "waiting"
				if mode == "observe" {
					state = "completed"
				}
				return protocol.Handoff{RunID: j.Assignment.Job.RunID, CaseID: j.Assignment.Job.CaseID, DeviceID: j.Assignment.DeviceID, RequestID: originalID, ExpiresAt: until, StepID: st.ID, State: state}, time.Now().UnixMilli(), nil
			}
			res, err := e.Execute(t.Context(), phone, &j)
			if err != nil || res == nil || res.Verdict != "passed" || (phone.restores == 1) != tc.want || len(p.taps) > 0 || p.shots > 0 || j.Checkpoint != 2 {
				t.Fatalf("result=%v err=%v restores=%d taps=%v shots=%d", res, err, phone.restores, p.taps, p.shots)
			}
		})
	}
}

func TestWaitingRequiresNavigationArrivalBeforeAnotherRevision(t *testing.T) {
	for _, arrived := range []bool{true, false} {
		name := "ambiguous dispatch"
		if arrived {
			name = "verified original destination"
		}
		t.Run(name, func(t *testing.T) {
			p, j := pageFixture(t)
			origin := p.screen
			reqId, expiresAt := j.HandoffID, j.HandoffUntil
			wakes := make(chan struct{}, 1)
			stage, version, views := 0, 1, 0
			e := Executor{Store: recoveryStore(t), ScreenChanged: wakes}
			e.HandoffVision = func(ctx context.Context, req protocol.HandoffVisionRequest) (protocol.VisionAssessment, error) {
				views++
				if req.RequestID != reqId || req.RecheckRevision != version {
					t.Fatal(req.RecheckRevision, version)
				}
				if version == 2 && !arrived && len(req.NavigationLabels) != 0 {
					t.Fatal("uncertain tap exposed again", req.NavigationLabels)
				}
				if version == 1 && stage == 0 {
					stage = 1
				}
				return protocol.VisionAssessment{Decision: "navigate", TargetText: "设备列表"}, nil
			}
			p.tap = func(_ context.Context, ref string) error {
				if ref != handoffNavLocator(protocol.Android, "设备列表").Value {
					t.Fatal(ref)
				}
				if arrived {
					p.screen = &HandoffPage{Width: 200, Height: 200, Labels: []HandoffPageLabel{{Text: "设备列表", Heading: true, Bounds: image.Rect(50, 25, 115, 36)}}}
				}
				return nil
			}
			e.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				if mode == "open" {
					if stage == 1 && j.HandoffNavigation && len(p.taps) == 1 && (!arrived || j.HandoffNavArrived) {
						p.screen = origin // tester deviates after a verified arrival, or uncertain dispatch is still unresolved.
						version, stage = 2, 2
					} else if stage == 2 && views == 2 && (len(p.taps) == 2 || !arrived) {
						p.state["done"] = "已核对"
					}
					select {
					case wakes <- struct{}{}:
					default:
					}
				}
				state := "waiting"
				if mode == "observe" {
					state = "completed"
				}
				return protocol.Handoff{RunID: j.Assignment.Job.RunID, CaseID: j.Assignment.Job.CaseID, DeviceID: j.Assignment.DeviceID, RequestID: reqId, ExpiresAt: expiresAt, StepID: "done", State: state, RecheckRevision: version}, time.Now().UnixMilli(), nil
			}
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			res, err := e.Execute(ctx, p, &j)
			want := 1
			if arrived {
				want = 2
			}
			if err != nil || res == nil || res.Verdict != "passed" || views != 2 || len(p.taps) != want || j.Checkpoint != 2 {
				t.Fatalf("views=%d taps=%d/%d stage=%d result=%v err=%v", views, len(p.taps), want, stage, res, err)
			}
		})
	}
}

func TestWaitingOnlyOffersOneTappableNonTitle(t *testing.T) {
	labels := []string{"设备列表"}
	p := HandoffPage{Labels: []HandoffPageLabel{{Text: "设备列表", Static: true}}}
	if len(p.visibleLabels(labels)) != 0 {
		t.Fatal("static control offered")
	}
	p.Labels[0] = HandoffPageLabel{Text: "设备列表", Heading: true}
	if len(p.visibleLabels(labels)) != 0 {
		t.Fatal("current title offered as a route")
	}
	p.Labels = append(p.Labels, HandoffPageLabel{Text: "设备列表"})
	if len(p.visibleLabels(labels)) != 0 {
		t.Fatal("ambiguous destination offered")
	}
}
