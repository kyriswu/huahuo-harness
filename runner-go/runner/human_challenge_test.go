package runner

import (
	"context"
	"io"
	"reflect"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func challengeReceipt(j *Journal, mode string) (protocol.Handoff, int64) {
	now := time.Now().UnixMilli()
	h := protocol.Handoff{RunID: j.Assignment.Job.RunID, CaseID: j.Assignment.Job.CaseID, DeviceID: j.Assignment.DeviceID,
		StepID: j.Assignment.Job.Steps[j.Checkpoint].ID, RequestID: "6fa3159b-7624-4727-bdab-20cbf1900474", State: "waiting", ExpiresAt: j.HandoffUntil}
	if mode == "observe" {
		h.State = "completed"
	}
	return h, now
}

func TestHumanChallengeChecksOriginalEvidenceUnderOrAfterTheDialog(t *testing.T) {
	for _, tc := range []struct {
		name, want                       string
		dialogStays, missingProof, stale bool
	}{
		{name: "person clears dialog and business state verified", want: "passed"},
		{name: "human reply with dialog untouched", dialogStays: true, want: "blocked"},
		{name: "dialog gone but business assertion absent", missingProof: true, want: "failed"},
		{name: "old completed request cannot clear a new dialog", stale: true, want: "needs-review"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			j := journal(step("record", "assertVisible"))
			phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Kind: "permission", Text: "是否允许访问麦克风？"}}
			phone.state = map[string]string{"record": "语音记录"}
			e := Executor{Store: recoveryStore(t)}
			var modes []string
			e.Handoff = func(ctx context.Context, id, mode string) (protocol.Handoff, int64, error) {
				modes = append(modes, mode)
				h, now := challengeReceipt(&j, mode)
				if mode == "open" {
					saved, err := e.Store.Load()
					if err != nil || saved[0].HandoffChallenge != "permission" || saved[0].HandoffUntil <= now {
						t.Fatal("handoff was not durable before open", err)
					}
					switch {
					case tc.stale:
						h.State = "completed"
					case tc.dialogStays:
						h.Reply = &protocol.HandoffReply{Decision: "blocked", Source: "admin"}
					default:
						phone.alert = nil
					}
					if tc.missingProof {
						delete(phone.state, "record")
					}
				}
				if mode == "expire" {
					h.State = "blocked"
				}
				return h, now, nil
			}
			result, err := e.Execute(context.Background(), phone, &j)
			if err != nil || result == nil || result.Verdict != tc.want || phone.clicks != 0 || len(phone.taps) != 0 {
				t.Fatalf("result=%+v err=%v modes=%v", result, err, modes)
			}
			if tc.dialogStays && !reflect.DeepEqual(modes, []string{"open", "expire"}) {
				t.Fatal(modes)
			}
		})
	}
}

func TestHumanChallengeAfterTapSurvivesRestartWithoutReplayingTap(t *testing.T) {
	tap := step("send", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "new-item"}
	j := journal(tap)
	phone := &recoverySession{foreground: fixtureApp}
	phone.state = map[string]string{"send": "发送"}
	phone.tap = func(context.Context, string) error {
		phone.alert = &Alert{Kind: "permission", Text: "是否允许继续？"}
		return nil
	}
	e := Executor{Store: recoveryStore(t)}
	ctx, cancel := context.WithCancel(context.Background())
	e.Handoff = func(_ context.Context, id, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		cancel()
		return h, now, nil
	}
	result, err := e.Execute(ctx, phone, &j)
	if err != nil || result != nil || j.PendingStep != tap.ID || j.HandoffChallenge != "permission" || len(phone.taps) != 1 {
		t.Fatalf("interrupted %+v %v %+v", result, err, j)
	}
	stored, err := e.Store.Load()
	if err != nil || len(stored) != 1 {
		t.Fatal(err)
	}
	j = stored[0]
	deadline, id := j.HandoffUntil, j.HandoffID
	phone.alert = nil
	phone.state["new-item"] = "新记录"
	e.Handoff = func(ctx context.Context, step, mode string) (protocol.Handoff, int64, error) {
		if j.HandoffUntil != deadline || j.HandoffID != id || mode != "observe" {
			t.Fatal(mode, j.HandoffID)
		}
		h, now := challengeReceipt(&j, mode)
		return h, now, nil
	}
	result, err = e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || len(phone.taps) != 1 || j.HandoffChallenge != "" {
		t.Fatalf("resumed result=%+v err=%v taps=%v", result, err, phone.taps)
	}
}

func TestHumanChallengeBeforeTapDoesNotReplayHumanCompletedAction(t *testing.T) {
	tap := step("submit", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "receipt"}
	j := journal(tap)
	phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Kind: "permission", Text: "需要授权"}}
	phone.state = map[string]string{"submit": "提交"}
	e := Executor{Store: recoveryStore(t), Handoff: func(ctx context.Context, id, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		if mode == "open" {
			phone.alert = nil
			phone.state["receipt"] = "新记录"
		}
		return h, now, nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "needs-review" || len(phone.taps) > 0 || !strings.Contains(result.Message, "点击前") {
		t.Fatalf("%+v %v %v", result, err, phone.taps)
	}
}

type challengeTestCloud struct {
	apkCloud
	event   func(protocol.Event) error
	handoff func(string, string, string) (protocol.Handoff, int64, error)
}

type progressSession struct {
	recoverySession
	reads int
}

func (s *progressSession) CurrentAlert(ctx context.Context) (*Alert, error) {
	if s.alert != nil {
		s.reads++
		if s.reads == 2 {
			s.alert = nil
			s.state["receipt"] = "保存完成"
		}
	}
	return s.alert, nil
}

func TestHumanChallengeTransientOverlaySettlesWithoutAnyHandoff(t *testing.T) {
	tap := step("save", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "receipt"}
	j := journal(tap, step("receipt", "assertVisible"))
	phone := &progressSession{recoverySession: recoverySession{foreground: fixtureApp}}
	phone.state = map[string]string{"save": "保存"}
	phone.tap = func(context.Context, string) error {
		phone.alert = &Alert{Text: "保存中"}
		return nil
	}
	e := Executor{Store: recoveryStore(t), Handoff: func(context.Context, string, string) (protocol.Handoff, int64, error) {
		t.Fatal("transient progress dialog should resolve without involving a person")
		return protocol.Handoff{}, 0, nil
	}}
	result, err := e.Execute(t.Context(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || len(phone.taps) != 1 || phone.clicks != 0 || j.Checkpoint != 2 {
		t.Fatal(result, err, phone.taps, phone.clicks, j.Checkpoint)
	}
}

func TestPersistentPassiveOverlayIsNotAnOperatorDecision(t *testing.T) {
	j := journal(step("record", "assertVisible"))
	phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Kind: "passive", Text: "保存中"}}
	if err := (Executor{}).tapOverlay(t.Context(), phone, &j, protocol.Step{}); err != ErrUIUnavailable {
		t.Fatalf("passive progress has no operator choice: %v", err)
	}
}

func (c *challengeTestCloud) Event(_ context.Context, _ protocol.Lease, event protocol.Event) error {
	return c.event(event)
}

func (c *challengeTestCloud) ChallengeHandoff(_ context.Context, _ protocol.Lease, step, mode, challenge string) (protocol.Handoff, int64, error) {
	return c.handoff(step, mode, challenge)
}

func TestHumanChallengeFlushesEarlierReceiptThenFinishesRemainingSteps(t *testing.T) {
	tap := step("record", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "new-record"}
	final := step("new-record", "assertText")
	value := "本次录音"
	final.ExpectedText = &value
	j := journal(step("home", "assertVisible"), tap, final)
	d := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, ConnectionID: j.Assignment.ConnectionID, Platform: protocol.Android, Connection: "connected"}
	store := recoveryStore(t)
	phone := &recoverySession{foreground: fixtureApp}
	phone.state = map[string]string{"home": "首页", "record": "录音"}
	phone.tap = func(context.Context, string) error {
		phone.alert = &Alert{Kind: "permission", Text: "是否允许使用麦克风？"}
		return nil
	}
	var attempts int
	var receipts, modes []string
	api := &challengeTestCloud{event: func(ev protocol.Event) error {
		if ev.Kind == "step" {
			if ev.StepID == "home" {
				attempts++
				if attempts == 1 {
					return io.ErrUnexpectedEOF
				}
			}
			receipts = append(receipts, ev.StepID)
		}
		return nil
	}, handoff: func(stepID, mode, challenge string) (protocol.Handoff, int64, error) {
		if stepID != "record" || challenge != "permission" || !reflect.DeepEqual(receipts, []string{"home"}) {
			t.Fatalf("handoff out of sequence: %s %s %v", stepID, challenge, receipts)
		}
		modes = append(modes, mode)
		if mode == "open" {
			phone.alert = nil
			phone.state["new-record"] = value
		}
		stored, err := store.Load()
		if err != nil || len(stored) != 1 {
			t.Fatal(err)
		}
		h, now := challengeReceipt(&stored[0], mode)
		return h, now, nil
	}}
	svc := Service{Cloud: api, Store: store, AppIDs: map[string]string{protocol.Android: fixtureApp},
		Drivers: map[string]Driver{protocol.Android: buildDriverFixture{open: func(bool) (Session, error) { return phone, nil }}}}
	now := time.Now().UnixMilli()
	saved, err := svc.runAssignment(t.Context(), j, d, protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + 30000}, false)
	var steps []string
	for _, ev := range saved.Events {
		if ev.Kind == "step" {
			steps = append(steps, ev.StepID)
		}
	}
	if err != nil || saved.Result == nil || saved.Result.Verdict != "passed" || saved.Checkpoint != 3 ||
		!reflect.DeepEqual(steps, []string{"home", "record", "new-record"}) || len(phone.taps) != 1 ||
		!reflect.DeepEqual(modes, []string{"open", "observe"}) || attempts != 2 {
		t.Fatalf("result=%+v err=%v step receipts=%v handoff=%v taps=%v attempts=%d", saved.Result, err, steps, modes, phone.taps, attempts)
	}
}

func TestConsecutiveHumanChallengesContinueOneStepOnlyAfterOriginalProof(t *testing.T) {
	for _, mainProof := range []bool{true, false} {
		t.Run(map[bool]string{true: "proof-found", false: "proof-missing"}[mainProof], func(t *testing.T) {
			j := journal(step("record", "assertVisible"))
			phone := &recoverySession{foreground: fixtureApp, alert: &Alert{Kind: "permission"}}
			phone.state = map[string]string{}
			r := Executor{Store: recoveryStore(t)}
			firstID := "6fa3159b-7624-4727-bdab-20cbf1900474"
			secondID := "4c33bbff-76d6-4961-9505-ca000b375afe"
			phases := []string{}
			r.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
				h, now := challengeReceipt(&j, mode)
				phases = append(phases, j.HandoffChallenge+":"+mode)
				switch j.HandoffChallenge {
				case "permission":
					if mode != "open" || j.HandoffPrevious != "" {
						t.Fatal(j, mode)
					}
					phone.alert = &Alert{Kind: "system", Text: "请使用面容 ID 验证身份"}
				case "biometric":
					if j.HandoffPrevious != firstID {
						t.Fatal("lost predecessor identity")
					}
					h.RequestID = secondID
					if mode == "open" {
						phone.alert = nil
						if mainProof {
							phone.state["record"] = "主页面"
						}
					}
				default:
					t.Fatal(j.HandoffChallenge)
				}
				return h, now, nil
			}
			result, err := r.Execute(t.Context(), phone, &j)
			want := map[bool]string{true: "passed", false: "failed"}[mainProof]
			if err != nil || result == nil || result.Verdict != want || phone.clicks != 0 || len(phone.taps) != 0 {
				t.Fatalf("result=%+v err=%v phases=%v", result, err, phases)
			}
			if !reflect.DeepEqual(phases, []string{"permission:open", "biometric:open", "biometric:observe"}) {
				t.Fatal(phases)
			}
		})
	}
}

func TestSuccessorHandoffRestartsWithSamePredecessorAndDoesNotTapAgain(t *testing.T) {
	tap := step("send", "tap")
	tap.After = &protocol.Locator{Using: "id", Value: "receipt"}
	j := journal(tap)
	phone := &recoverySession{foreground: fixtureApp}
	phone.state = map[string]string{"send": "发送"}
	phone.tap = func(context.Context, string) error { phone.alert = &Alert{Kind: "permission"}; return nil }
	store := recoveryStore(t)
	r := Executor{Store: store}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	parent := "6fa3159b-7624-4727-bdab-20cbf1900474"
	child := "4c33bbff-76d6-4961-9505-ca000b375afe"
	r.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		if j.HandoffChallenge == "permission" {
			phone.alert = &Alert{Text: "请使用指纹验证"}
			return h, now, nil
		}
		if mode != "open" || j.HandoffPrevious != parent {
			t.Fatal(j, mode)
		}
		// The cloud opened child, but the response was lost while restarting.
		cancel()
		return protocol.Handoff{}, 0, context.Canceled
	}
	res, err := r.Execute(ctx, phone, &j)
	if err != nil || res != nil || len(phone.taps) != 1 {
		t.Fatalf("interrupted %+v %v %v", res, err, phone.taps)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatal(saved, err)
	}
	j = saved[0]
	if j.HandoffID != "" || j.HandoffPrevious != parent || j.HandoffTransitions != 1 || j.PendingStep != "send" {
		t.Fatal(j)
	}
	deadline := j.HandoffUntil
	r.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
		h, now := challengeReceipt(&j, mode)
		if j.HandoffPrevious != parent || j.HandoffUntil != deadline || j.HandoffChallenge != "biometric" {
			t.Fatal(j, mode)
		}
		h.RequestID = child
		phone.alert = nil
		phone.state["receipt"] = "已发送"
		return h, now, nil
	}
	res, err = r.Execute(t.Context(), phone, &j)
	if err != nil || res == nil || res.Verdict != "passed" || len(phone.taps) != 1 || j.HandoffPrevious != "" || j.HandoffTransitions != 0 {
		t.Fatalf("resumed %+v %v %v", res, err, phone.taps)
	}
}
