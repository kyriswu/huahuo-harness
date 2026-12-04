package runner

import (
	"context"
	"errors"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const manualVerificationKind = "manual-verification"
const assertionReviewKind = "assertion-review"

var errChallengeUnverified = errors.New("当前手机现场仍需人工判断，保留原步骤和记录，请复核后继续。")
var errVisualReview = errors.New("当前证据不足以核实本步骤的预期结果，已保留现场记录供复核。")
var errBusinessReview = errors.New("执行中出现会员开通提示。请核对当时的测试账号和权益，再判断产品是否符合本条用例。")

func knownChallenge(kind string) bool {
	switch kind {
	case "permission", "picker", "biometric", "membership", "unexpected-prompt", "pairing-button", manualVerificationKind, assertionReviewKind:
		return true
	}
	return false
}

// If a postcondition is itself the expected dialog, corroborate it with the
// approved selector and the text inside the dialog. Controls behind it cannot pass.
func (e Executor) tapOverlay(ctx context.Context, session Session, j *Journal, step protocol.Step) error {
	ui, ok := session.(alertSession)
	if !ok {
		return nil
	}
	scope := stepRecovery{executor: e, journal: j, step: step, session: session}
	settleUntil := time.Now().Add(1500 * time.Millisecond)
	for {
		alert, err := ui.CurrentAlert(ctx)
		if err != nil || alert == nil {
			return err
		}
		if err := scope.alertScope(ctx); err != nil {
			return err
		}
		if step.After != nil {
			proofStep := protocol.Step{ID: step.ID, Action: "assertVisible", Target: *step.After, ExpectedText: tapExpectedText(j, step)}
			probe := stepRecovery{journal: j, step: proofStep, session: session}
			proof, err := probe.readAlertProof(ctx, ui, alert)
			if err != nil || proof != nil {
				return err
			}
		}
		if acted, actErr := scope.dismissLowRiskOverlay(ctx, alert); actErr != nil {
			return actErr
		} else if acted {
			continue
		}
		if challenge := alert.humanChallenge(); challenge != nil {
			return challenge
		}
		// Transient progress dialogs commonly cover the result immediately
		// after a tap. Wait read-only; never send another input.
		if j.PendingStep == "" || !time.Now().Before(settleUntil) {
			if alert.Kind == "passive" {
				return ErrUIUnavailable
			}
			return &HumanChallenge{Kind: "unexpected-prompt"}
		}
		if err := wait(ctx, min(250*time.Millisecond, time.Until(settleUntil))); err != nil {
			return err
		}
	}
}

// A picker can remain in the hierarchy underneath a permission prompt.
// Only accept evidence from a native permission surface for this application.
func pickerPermission(ctx context.Context, session Session, j *Journal, ui alertSession) error {
	if j.Assignment.Job.Platform == protocol.IOS {
		if native, ok := session.(permissionSession); ok {
			title, _, err := native.PermissionDialog(ctx, j.Assignment.Job.AppID, "")
			if err != nil || title == "" {
				return err
			}
			return &HumanChallenge{Kind: "permission"}
		}
		return nil
	}
	alert, err := ui.CurrentAlert(ctx)
	if err != nil || alert == nil || alert.Kind != "permission" {
		return err
	}
	scope := stepRecovery{journal: j, session: session}
	if err := scope.alertScope(ctx); err != nil {
		return err
	}
	return &HumanChallenge{Kind: "permission"}
}

func challengeCleared(ctx context.Context, session Session, j *Journal, inspectPicker bool, pickerPending func(context.Context, bool) error, report func(string) error) (bool, error) {
	if j.HandoffChallenge == "pairing-button" || j.HandoffChallenge == assertionReviewKind {
		// Read the original condition without changing the phone.
		return (Executor{}).explicitHandoffObserved(ctx, session, j, j.Assignment.Job.Steps[j.Checkpoint], nil)
	}
	ui, ok := session.(alertSession)
	if !ok {
		return false, errChallengeUnverified
	}
	if locker, ok := session.(interface {
		IsLocked(context.Context) (bool, error)
	}); ok {
		locked, err := locker.IsLocked(ctx)
		if err != nil || locked {
			return false, err
		}
	}
	if j.HandoffChallenge == "picker" && j.Checkpoint < len(j.Assignment.Job.Steps) {
		step := j.Assignment.Job.Steps[j.Checkpoint]
		p, ok := session.(pickerSession)
		if !ok || step.Picker == nil {
			return false, errChallengeUnverified
		}
		if inspectPicker {
			if err := pickerPermission(ctx, session, j, ui); err != nil {
				return false, err
			}
		}
		visible, _, err := p.PickerItems(ctx, j.Assignment.Job.AppID, step.Picker.Kind, step.Picker.Label)
		if err == nil && visible && pickerPending != nil {
			return false, pickerPending(ctx, true)
		}
		if visible || err != nil {
			return false, err
		}
		if step.After == nil {
			return false, errChallengeUnverified
		}
		// Embedded system views can report the host app as foreground even before
		// a file is selected. Wait for its actual import/attachment receipt.
		proof, err := readProof(ctx, session, j.Assignment.Job.AppID, *step.After, tapExpectedText(j, step), true)
		if proof != nil && err == nil {
			if overlay := pickerPermission(ctx, session, j, ui); overlay != nil {
				return false, overlay
			}
		}
		if proof == nil && err == nil && pickerPending != nil {
			return false, pickerPending(ctx, false)
		}
		return proof != nil, err
	}
	alert, err := ui.CurrentAlert(ctx)
	if err != nil {
		return false, err
	}
	if alert != nil {
		scope := stepRecovery{journal: j, session: session}
		if err := scope.alertScope(ctx); err != nil {
			return false, err
		}
		if report != nil && j.HandoffChallenge == "permission" {
			if err := report(alert.overlayHint()); err != nil {
				return false, err
			}
		}
		if next := alert.humanChallenge(); next != nil && next.Kind != j.HandoffChallenge {
			return false, next
		}
		return false, nil
	}
	if report != nil && j.HandoffChallenge == "permission" {
		if err := report(""); err != nil {
			return false, err
		}
	}
	if j.HandoffChallenge == "permission" && j.PendingTapProof && j.Checkpoint < len(j.Assignment.Job.Steps) {
		step := j.Assignment.Job.Steps[j.Checkpoint]
		if step.Picker != nil {
			if p, ok := session.(pickerSession); ok {
				visible, _, err := p.PickerItems(ctx, j.Assignment.Job.AppID, step.Picker.Kind, step.Picker.Label)
				if err != nil {
					return false, err
				}
				if visible {
					return false, &HumanChallenge{Kind: "picker"}
				}
			}
		}
		if step.Permission != nil && step.After != nil && !step.Permission.RequirePrompt {
			// Keep the same bounded request while the person corrects a setting.
			// The final business/choice verdict is checked by the original step.
			proof, _, err := readPermissionOutcome(ctx, session, j, step)
			return proof != nil, err
		}
	}
	if err := verifyForeground(ctx, session, j.Assignment.Job.AppID); err != nil {
		return false, err
	}
	return true, nil
}

func (e Executor) attemptOriginal(ctx context.Context, session Session, j *Journal, step protocol.Step) error {
	// Start the shared result window only after the tap, or on the first
	// read after reconnecting. Time spent locating or tapping is separate.
	probe := ctx
	var cancel context.CancelFunc
	resultContext := func() context.Context {
		if step.ManualVerification != "" && cancel == nil {
			probe, cancel = context.WithTimeout(ctx, time.Duration(step.TimeoutMs)*time.Millisecond)
		}
		return probe
	}
	defer func() {
		if cancel != nil {
			cancel()
		}
	}()
	if j.PendingStep == "" {
		err := e.executeStep(ctx, session, j, step, resultContext)
		var challenge *HumanChallenge
		if err == nil || !j.PendingTapProof || probe.Err() != nil || errors.Is(err, errPermissionNotObserved) || errors.Is(err, errPermissionChoiceUnverified) || errors.As(err, &challenge) ||
			errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) {
			return err
		}
	}
	// Once the intent is durable only the original postcondition may be observed.
	verified, err := e.recheckPendingTap(resultContext(), session, j)
	if !verified && err == nil {
		return errAmbiguousTap
	}
	return err
}

func (e Executor) guidedStep(ctx context.Context, session Session, j *Journal, step protocol.Step) error {
	if j.HandoffChallenge == "" {
		err := e.attemptOriginal(ctx, session, j, step)
		var challenge *HumanChallenge
		if !errors.As(err, &challenge) && needsManualVerification(ctx, j, step, err) {
			challenge = &HumanChallenge{Kind: manualVerificationKind}
		}
		if challenge == nil || !knownChallenge(challenge.Kind) || e.Handoff == nil || step.Action == "handoff" {
			return err
		}
		if err := j.startHandoffDeadline(step); err != nil {
			return err
		}
		j.HandoffChallenge = challenge.Kind
		if err := e.append(j, "warning", step.ID, challenge.Error(), false); err != nil {
			return err
		}
	}
	for {
		deadline := j.HandoffUntil
		err := e.resumeHumanStep(ctx, session, j, step)
		var next *HumanChallenge
		if !errors.As(err, &next) {
			return err
		}
		if j.HandoffChallenge == "membership" {
			return errBusinessReview
		}
		if !knownChallenge(next.Kind) || next.Kind == j.HandoffChallenge || j.HandoffID == "" || j.HandoffTransitions >= 4 {
			return errChallengeUnverified
		}
		j.HandoffPrevious, j.HandoffID = j.HandoffID, ""
		j.HandoffTransitions++
		j.HandoffChallenge = next.Kind
		// A new prompt on this step shares the original deadline. After a
		// restart the cloud also caps the successor at the previous request.
		if j.HandoffUntil == 0 {
			j.HandoffUntil = deadline
			if err := j.startHandoffDeadline(step); err != nil {
				return err
			}
		}
		if err := e.append(j, "warning", step.ID, "手机出现下一项本人操作。"+next.Error(), false); err != nil {
			return err
		}
	}
}

func needsManualVerification(ctx context.Context, j *Journal, step protocol.Step, err error) bool {
	return ctx.Err() == nil && step.Action == "tap" && step.ManualVerification != "" && step.After != nil &&
		step.Permission == nil && step.Picker == nil && step.ExternalCompletion == nil && !step.RepeatSafe &&
		j.PendingStep == step.ID && j.PendingTapProof && !j.PendingAlert && !errors.Is(err, ErrDeviceDisconnected) &&
		(errors.Is(err, errMissing) || errors.Is(err, errNavigationUnverified) || errors.Is(err, ErrSessionLost) ||
			errors.Is(err, context.DeadlineExceeded) || interruptedPageRead(err))
}

func (e Executor) waitForManualVerification(ctx context.Context, session Session, j *Journal, apply func(string) (protocol.Handoff, error)) error {
	lock, ok := session.(interface {
		IsLocked(context.Context) (bool, error)
	})
	if !ok {
		return errChallengeUnverified
	}
	for ctx.Err() == nil {
		status, err := apply("open")
		if err != nil {
			return err
		}
		if status.State == "expired" || (status.State != "completed" && time.Now().UnixMilli() >= j.HandoffUntil) {
			return errHandoffExpired
		}
		if status.State == "blocked" || status.Reply != nil && status.Reply.Decision == "blocked" {
			if status.State == "waiting" {
				if _, err := apply("expire"); err != nil {
					return err
				}
			}
			return errors.New("操作员反馈无法确认当前步骤。")
		}
		confirmed := status.Reply != nil && status.Reply.Decision == "confirmed"
		if status.State == "completed" && !confirmed {
			return errChallengeUnverified
		}
		if confirmed {
			read, stop := context.WithTimeout(ctx, 3*time.Second)
			locked, err := lock.IsLocked(read)
			if err == nil && !locked {
				err = verifyForeground(read, session, j.Assignment.Job.AppID)
			}
			stop()
			if err == nil && !locked {
				if status.State != "completed" {
					status, err = apply("observe")
					if err != nil {
						return err
					}
				}
				if status.State == "completed" && status.Reply != nil && status.Reply.Decision == "confirmed" {
					return nil
				}
				return errChallengeUnverified
			}
			if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
				return err
			}
		}
		if time.Now().UnixMilli() >= j.HandoffUntil {
			return errHandoffExpired
		}
		if err := awaitHandoffChange(ctx, e.ScreenChanged, min(time.Second, time.Until(time.UnixMilli(j.HandoffUntil)))); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func (e Executor) resumeHumanStep(ctx context.Context, session Session, j *Journal, step protocol.Step) error {
	if j.HandoffChallenge == manualVerificationKind || j.HandoffChallenge == assertionReviewKind {
		return e.handoff(ctx, session, j, step)
	}
	if j.HandoffUntil != 0 {
		if err := e.handoff(ctx, session, j, step); err != nil {
			return err
		}
		j.HandoffUntil = 0
		j.HandoffProof = nil
		message := "已在手机核实提示消失并返回目标应用，继续检查原业务条件。"
		if j.HandoffChallenge == "pairing-button" {
			message = "手机已显示本步骤约定的结果，继续按原用例核对。"
		}
		if err := e.append(j, "recovery", step.ID, message, false); err != nil {
			return err
		}
	}
	if j.HandoffChallenge == "membership" {
		return errBusinessReview
	}
	if step.Action == "tap" && j.PendingStep == "" {
		if step.After == nil {
			return errChallengeUnverified
		}
		// A person may already have completed the action. Without a verified
		// pre-tap baseline, an already-visible result cannot prove who caused it.
		read, cancel := context.WithTimeout(ctx, 3*time.Second)
		proof, err := readProof(read, session, j.Assignment.Job.AppID, *step.After, tapExpectedText(j, step), false)
		cancel()
		if err != nil {
			return err
		}
		if proof != nil {
			return errPreexistingTapProof
		}
	}
	return e.attemptOriginal(ctx, session, j, step)
}
