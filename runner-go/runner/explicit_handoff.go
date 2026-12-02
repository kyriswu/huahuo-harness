package runner

import (
	"context"
	"slices"

	"huahuo.dev/harness/runner/protocol"
)

const (
	overlayPermission = "手机出现授权或同意请求。请按用例核对。如果没有指定选项，请保留弹窗并反馈。"
	overlayBiometric  = "手机正在等待本人验证。请按用例处理指纹或人脸提示，再继续原操作。"
	overlayCleared    = "刚才的授权或验证提示已消失，继续核对原操作。"
)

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
	if err != nil {
		return false, err
	}
	scope := stepRecovery{journal: j, session: session}
	if alert == nil {
		target, err := readProof(ctx, session, j.Assignment.Job.AppID, step.Target, step.ExpectedText, true)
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
