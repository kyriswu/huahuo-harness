package runner

import (
	"context"
	"errors"
	"slices"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const (
	handoffStateOnly  = "已核实约定的结束状态，缺少本次人工操作经过的证据。"
	overlayPermission = "手机出现授权或同意请求。请按用例核对。如果没有指定选项，请保留弹窗并反馈。"
	overlayBiometric  = "手机正在等待本人验证。请按用例处理指纹或人脸提示，再继续原操作。"
	overlayCleared    = "刚才的授权或验证提示已消失，继续核对原操作。"
)

// A signed assertion immediately before the handoff can name its starting
// value. Positions, missing elements and unrelated page text cannot identify
// the same control across a change of state.
func handoffActionStart(j *Journal) *protocol.Step {
	steps, i := j.Assignment.Job.Steps, j.Checkpoint
	if i <= 0 || i >= len(steps) {
		return nil
	}
	before, after := &steps[i-1], &steps[i]
	if after.Action != "handoff" || !after.VerifyAction || before.Action != "assertText" || before.Target != after.Target ||
		(after.Target.Using != "id" && after.Target.Using != "accessibility id") ||
		before.ExpectedText == nil || after.ExpectedText == nil || *before.ExpectedText == "" || *after.ExpectedText == "" ||
		*before.ExpectedText == *after.ExpectedText {
		return nil
	}
	return before
}

// The frame reader requires an unlocked, unobscured app and a unique match.
// Persist only the phase of the observation, never the control's contents.
func handoffActionValue(ctx context.Context, session Session, j *Journal, step protocol.Step) bool {
	probe, cancel := context.WithTimeout(ctx, time.Duration(step.TimeoutMs)*time.Millisecond)
	defer cancel()
	frame, err := markerFrame(probe, session, j, []protocol.Locator{step.Target}, step.ExpectedText)
	if err != nil || probe.Err() != nil || len(frame) != 1 {
		return false
	}
	match, err := matchingElement(frame[0], step.ExpectedText, true)
	return err == nil && match != nil && match.Ref != ""
}

func explicitHandoffOverlay(events []protocol.Event, stepID string) string {
	for i := len(events) - 1; i >= 0; i-- {
		event := events[i]
		if event.StepID != stepID || event.Kind != "recovery" {
			continue
		}
		switch event.Message {
		case overlayCleared:
			return ""
		case overlayPermission, overlayBiometric:
			return event.Message
		}
	}
	return ""
}

func (e Executor) explicitHandoffReporter(j *Journal, stepID string) func(string) error {
	last := explicitHandoffOverlay(j.Events, stepID)
	candidate := last
	return func(hint string) error {
		// Two consecutive existing observations distinguish persistent prompts
		// from a transient sheet. Never open a second request for an overlay.
		if hint != candidate {
			candidate = hint
			if hint != "" {
				return nil
			}
		}
		if j.HandoffID == "" || hint == last {
			return nil
		}
		last = hint
		if hint == "" {
			hint = overlayCleared
		}
		return e.append(j, "recovery", stepID, hint, false)
	}
}

type handoffFrameReader interface {
	ReadHandoffFrame(context.Context, protocol.Locator, []string, string) ([]Element, *HandoffLayout, error)
}

func observeHandoffFrame(ctx context.Context, session Session, j *Journal, step protocol.Step, report func(string) error) (bool, *HandoffLayout, error) {
	if reader, ok := session.(handoffFrameReader); ok && step.Action == "handoff" && !step.VerifyAction {
		job := j.Assignment.Job
		elements, layout, err := reader.ReadHandoffFrame(ctx, step.Target, job.Recovery.NavigationLabels, job.RunID)
		if err == nil {
			target, _ := matchingElement(elements, step.ExpectedText, true)
			if report != nil {
				err = report("")
			}
			return target != nil, normalizeHandoffLayout(layout), err
		}
		if !errors.Is(err, ErrSeparateObservation) {
			return false, nil, err
		}
	}
	done, err := explicitHandoffObserved(ctx, session, j, step, report)
	return done, nil, err
}

// App trees can expose the home page while the phone is locked or a modal is
// covering it. Bracket every positive observation before closing the request.
func explicitHandoffObserved(ctx context.Context, session Session, j *Journal, step protocol.Step, report func(string) error) (bool, error) {
	unlocked := func() (bool, error) {
		if screen, ok := session.(interface {
			IsLocked(context.Context) (bool, error)
		}); ok {
			locked, err := screen.IsLocked(ctx)
			return !locked, err
		}
		return true, nil
	}
	current := func() (*Alert, error) {
		if device, ok := session.(interface {
			HandoffAlert(context.Context) (*Alert, error)
		}); ok {
			return device.HandoffAlert(ctx)
		}
		if device, ok := session.(alertSession); ok {
			return device.CurrentAlert(ctx)
		}
		return nil, nil
	}
	if ok, err := unlocked(); err != nil || !ok {
		return false, err
	}
	alert, err := current()
	if err != nil || (alert != nil && step.Action != "handoff") {
		// A pairing-button request expects the original page behind any
		// dialog. Only an explicit handoff may name a target inside a modal.
		return false, err
	}
	scope := stepRecovery{journal: j, session: session}
	if alert == nil {
		target, err := readProof(ctx, session, j.Assignment.Job.AppID, step.Target, step.ExpectedText, step.Action == "handoff")
		if err != nil {
			return false, err
		}
		if target == nil {
			if report != nil {
				return false, report("")
			}
			return false, nil
		}
	} else {
		if err := scope.alertScope(ctx); err != nil {
			return false, err
		}
		if alert.ContainsTarget == nil {
			return false, nil
		}
		matches, err := alert.ContainsTarget(ctx, step.Target, step.ExpectedText)
		if err != nil {
			return false, err
		}
		if !matches {
			if report == nil {
				return false, nil
			}
			if challenge := alert.humanChallenge(); challenge != nil {
				switch challenge.Kind {
				case "permission":
					return false, report(overlayPermission)
				case "biometric":
					return false, report(overlayBiometric)
				}
			}
			return false, report("")
		}
	}
	now, err := current()
	if err != nil || (alert == nil) != (now == nil) {
		return false, err
	}
	if alert != nil {
		if alert.Kind != now.Kind || alert.Text != now.Text || !slices.Equal(alert.Buttons, now.Buttons) {
			return false, nil
		}
		if err := scope.alertScope(ctx); err != nil {
			return false, err
		}
	} else if err := verifyForeground(ctx, session, j.Assignment.Job.AppID); err != nil {
		return false, err
	}
	ok, err := unlocked()
	if ok && err == nil && report != nil {
		err = report("")
	}
	return ok, err
}
