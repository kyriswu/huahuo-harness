package runner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type Element struct {
	Ref     string
	Text    string
	Visible bool
}

type Session interface {
	Foreground(context.Context) (string, error)
	Find(context.Context, protocol.Locator) ([]Element, error)
	Tap(context.Context, string) error
	Screenshot(context.Context) ([]byte, error)
	Close(context.Context) error
}

// Drivers verify the current transport before opening a session. launch is false on resume.
type Driver interface {
	Discover(context.Context) ([]protocol.Device, error)
	Open(context.Context, protocol.Device, string, bool) (Session, error)
}

type SessionReopener interface {
	Reopen(context.Context, protocol.Device, string, string) (Session, error)
}

type IdentifiedSession interface {
	SessionID() string
}

var ErrSessionLost = errors.New("the automation session expired")
var ErrDeviceDisconnected = errors.New("the verified device connection was lost")
var ErrUIUnavailable = errors.New("the device control tree is temporarily unavailable")
var ErrPageContentUnavailable = fmt.Errorf("%w: only page containers are visible", ErrUIUnavailable)

type ExchangeHandoff func(context.Context, string, string) (protocol.Handoff, int64, error)

type Executor struct {
	Store            *JournalStore
	Handoff          ExchangeHandoff
	Screenshots      bool
	Vision           AssessVision
	HandoffVision    func(context.Context, protocol.HandoffVisionRequest) (protocol.VisionAssessment, error)
	PermissionVision func(context.Context, protocol.PermissionVisionRequest) (string, error)
	ScreenChanged    <-chan struct{}
	Publish          func([]protocol.Event)
}

var ErrAppNotForeground = errors.New("the target app is no longer in the foreground")
var errHandoffExpired = errors.New("人工等待已到期，未在原期限内核实完成条件")
var errOperatorSkipped = errors.New("测试员选择跳过，本步未核实。")
var errOperatorAttested = errors.New("测试员确认本步已经完成，Runner 未独立核实。")
var errOperatorStopped = errors.New("测试员已终止本条用例。")
var errHandoffDeclined = errors.New("操作员反馈无法处理原步骤，人工等待已结束。")
var errNavigationUnverified = errors.New("未能核实指定页面是否已打开。这条用例已结束，未再次点击。")
var errMissing = errors.New("the expected UI state could not be verified")
var errTextMismatch = fmt.Errorf("%w: the visible text differs", errMissing)
var errAmbiguousTap = errors.New("the tap target or outcome was not uniquely confirmed")
var errNavigationAlreadyOpen = errors.New("已在目标页面，已核对约定标志，未再次点按入口。")
var errPreexistingTapProof = errors.New("点击前已经满足预期结果，无法核实本次点击的效果。请指定操作后新出现的控件或变化后的值。")

func (e Executor) append(j *Journal, kind, stepID, message string, advance bool) error {
	return e.appendEvent(j, protocol.Event{Kind: kind, StepID: stepID, Message: message}, advance)
}

func (e Executor) appendEvent(j *Journal, event protocol.Event, advance bool) error {
	event.Sequence = len(j.Events) + 1
	if advance && event.CompletionSource == "" && event.BranchPath == "" && j.VisualRecovery.AppliedRound > 0 && !j.VisualRecovery.Pending &&
		!j.Assignment.Job.Steps[j.Checkpoint].VerifyAction {
		event.RecoveryReceipt = &protocol.RecoveryReceipt{Round: j.VisualRecovery.AppliedRound, Outcome: "verified"}
	}
	j.Events = append(j.Events, event)
	if advance {
		j.Checkpoint++
		j.WindowRecoveryUntil = 0
		j.PickerRecovery = pickerRecovery{}
		j.SystemChoice, j.SystemChoiceReadOnly = "", false
		j.PendingStep, j.HandoffID, j.HandoffUntil, j.HandoffClockOffsetMs = "", "", 0, 0
		j.HandoffOrigin = nil
		j.HandoffProof, j.HandoffActionEvidence = nil, ""
		j.HandoffChallenge, j.HandoffPrevious, j.HandoffTransitions = "", "", 0
		j.RecoveryAttempts, j.VisionRequested, j.PendingAlert, j.PendingTapProof = 0, false, false, false
		j.HandoffViews, j.HandoffViewRevision = nil, 0
		j.resetHandoffNavigation()
		j.HandoffHomeAttempt, j.HandoffHomeArrived = false, false
		j.VisualRecovery = VisualRecovery{}
	}
	if err := e.Store.Save(j); err != nil {
		return err
	}
	if e.Publish != nil {
		e.Publish(j.Events)
	}
	return nil
}

func verifyForeground(ctx context.Context, session Session, appID string) error {
	foreground, err := session.Foreground(ctx)
	if err != nil {
		return err
	}
	if foreground != appID {
		return ErrAppNotForeground
	}
	return nil
}

func readProof(ctx context.Context, session Session, appID string, locator protocol.Locator, expected *string, unique bool) (*Element, error) {
	match, err := observeTarget(ctx, session, appID, locator, expected, unique)
	if err == errTextMismatch {
		return nil, nil // A handoff or postcondition may still be in progress.
	}
	return match, err
}

func observeTarget(ctx context.Context, session Session, appID string, locator protocol.Locator, expected *string, unique bool) (*Element, error) {
	if err := verifyForeground(ctx, session, appID); err != nil {
		return nil, err
	}
	elements, err := session.Find(ctx, locator)
	if err != nil {
		return nil, err
	}
	// An empty list is evidence of absence only while the expected app still owns the screen.
	if err := verifyForeground(ctx, session, appID); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return matchingElement(elements, expected, unique)
}

func matchingElement(elements []Element, expected *string, unique bool) (*Element, error) {
	if unique && len(elements) != 1 {
		return nil, nil
	}
	var mismatch error
	for _, element := range elements {
		if !element.Visible {
			continue
		}
		if expected != nil && element.Text != *expected {
			mismatch = errTextMismatch
			continue
		}
		return &element, nil
	}
	return nil, mismatch
}

func wait(ctx context.Context, length time.Duration) error {
	timer := time.NewTimer(length)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func waitProof(ctx context.Context, session Session, app string, locator protocol.Locator, expected *string, unique bool) (*Element, error) {
	return pollProof(ctx, func() (*Element, error) {
		return observeTarget(ctx, session, app, locator, expected, unique)
	})
}

func pollProof(ctx context.Context, observe func() (*Element, error)) (*Element, error) {
	return pollProofWhile(ctx, ctx, observe)
}

// A local recovery read may finish after polling closes. Only its own live
// read context can authorize accepting that frame.
func pollProofWhile(readCtx, pollCtx context.Context, observe func() (*Element, error)) (*Element, error) {
	for {
		started := time.Now()
		result, err := observe()
		readTime := time.Since(started)
		if err != nil && !errors.Is(err, ErrUIUnavailable) && err != errTextMismatch {
			return nil, err
		}
		if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
			return nil, err
		}
		if expired := readCtx.Err(); expired != nil && (err == nil || err == errTextMismatch) {
			return nil, expired
		}
		if result != nil {
			return result, nil
		}
		// When the last read completed, reserve that much time for another
		// one. A partial read at the deadline would discard a usable result
		// and trigger recovery. Use the read deadline since a recovery read
		// can have its own budget past the end of polling.
		const interval = 250 * time.Millisecond
		deadline, bounded := pollCtx.Deadline()
		readDeadline, readBounded := readCtx.Deadline()
		complete := err == nil || err == errTextMismatch
		tooLateToRead := complete && readBounded && time.Until(readDeadline) <= interval+readTime
		if bounded && (time.Until(deadline) <= interval || tooLateToRead) {
			<-pollCtx.Done()
		} else {
			_ = wait(pollCtx, interval)
		}
		if stop := pollCtx.Err(); stop != nil || bounded && !time.Now().Before(deadline) {
			if stop != nil && !errors.Is(stop, context.DeadlineExceeded) {
				return nil, stop
			}
			if err != nil {
				return nil, err
			}
			return nil, errMissing
		}
	}
}

func transientIOError(err error) bool {
	var transport net.Error
	var status *cloud.StatusError
	if errors.As(err, &status) {
		return status.Status == 408 || status.Status == 429 || status.Status >= 500
	}
	return errors.Is(err, ErrUIUnavailable) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.As(err, &transport)
}

// A local page read can be repeated. A lost session, changed foreground, or
// cancelled operation must reach the owner of that recovery path, even when
// the driver also reports a transport timeout.
func interruptedPageRead(err error) bool {
	return err != nil && transientIOError(err) && !errors.Is(err, ErrSessionLost) && !errors.Is(err, ErrDeviceDisconnected) &&
		!errors.Is(err, ErrAppNotForeground) && !errors.Is(err, context.Canceled)
}

// handoffDiagnostic is bounded so repeated polls can share one journal entry.
func handoffDiagnostic(err error) string {
	var status *cloud.StatusError
	var transport net.Error
	switch {
	case errors.As(err, &status):
		return fmt.Sprintf("HTTP %d", status.Status)
	case errors.As(err, &transport) && transport.Timeout():
		return "连接或读取超时"
	case errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF):
		return "响应中断"
	case errors.Is(err, ErrUIUnavailable):
		return "控件暂不可读"
	default:
		return "通信中断"
	}
}

const handoffLeftApp = "人工等待中，目标应用已离开前台或前台暂不可见，保留当前步骤。"
const handoffReturned = "已重新核实目标应用在前台，继续原人工步骤。"

// A restored request keeps its original deadline, including when it has expired.
func (j *Journal) startHandoffDeadline(step protocol.Step) error {
	if j.HandoffUntil != 0 {
		return nil
	}
	ms := j.Assignment.Job.HumanWaitMs
	if step.Action == "handoff" && step.WaitMs != 0 {
		ms = step.WaitMs
	}
	if ms == 0 {
		ms = (30 * time.Minute).Milliseconds()
	}
	if ms < 0 || ms > (2*time.Hour).Milliseconds() {
		return errors.New("invalid human handoff timeout")
	}
	j.HandoffUntil = time.Now().Add(time.Duration(ms) * time.Millisecond).UnixMilli()
	return nil
}

func (e Executor) handoff(ctx context.Context, session Session, j *Journal, step protocol.Step) error {
	if e.Handoff == nil {
		return errors.New("human handoff is unavailable")
	}
	var progress handoffProgress
	assertionReview := j.HandoffChallenge == assertionReviewKind
	operatorDecision := assertionReview || step.Action == "handoff" && j.HandoffChallenge == ""
	captureOrigin := j.HandoffID == "" && j.HandoffUntil == 0 && step.Action == "handoff" && j.HandoffChallenge == ""
	actionStart := handoffActionStart(j)
	if j.HandoffUntil == 0 {
		if actionStart != nil {
			j.HandoffActionEvidence = "before-open"
		}
		if err := j.startHandoffDeadline(step); err != nil {
			return err
		}
		if err := e.Store.Save(j); err != nil {
			return err
		}
	}
	// Store one diagnostic per error class without advancing the checkpoint or
	// recording app contents, selector strings or credentials.
	warn := func(message string) error {
		for _, event := range j.Events {
			if event.StepID == step.ID && event.Kind == "warning" && event.Message == message {
				return nil
			}
		}
		return e.append(j, "warning", step.ID, message, false)
	}
	deadlineReached := func() bool { return time.Now().UnixMilli() >= j.HandoffUntil }
	apply := func(mode string) (protocol.Handoff, error) {
		var start time.Time
		var h protocol.Handoff
		var serverTime int64
		// Sample before the first open. A resumed request may already have
		// been acted on, so never fill in its starting state retrospectively.
		if mode == "open" && captureOrigin {
			captureOrigin = false
			probe, cancel := context.WithTimeout(ctx, min(12*time.Second, time.Until(time.UnixMilli(j.HandoffUntil))))
			if layout := readHandoffLayout(probe, session, j); layout != nil {
				j.HandoffOrigin = layout.Marks
				if err := e.Store.Save(j); err != nil {
					cancel()
					return h, err
				}
			}
			cancel()
		}
		if j.HandoffActionEvidence == "before-open" {
			atStart := false
			if mode == "open" && !deadlineReached() {
				var absent *protocol.Locator
				if actionStart.Target != step.Target {
					absent = &step.Target
				}
				probe, cancel := context.WithDeadline(ctx, time.UnixMilli(j.HandoffUntil))
				var err error
				atStart, err = handoffActionFrame(probe, session, j, *actionStart, absent)
				cancel()
				if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
					return h, err // No request was sent; reconnect before asking the operator.
				}
				if ctx.Err() != nil {
					return h, ctx.Err()
				}
			}
			j.HandoffActionEvidence = ""
			if atStart {
				j.HandoffActionEvidence = "start"
			}
			// Seal the baseline before any RPC, even if an open reply gets lost.
			if err := e.Store.Save(j); err != nil {
				return h, err
			}
		}
		for {
			start = time.Now()
			// At the deadline only read/settle the durable request. A prior
			// observation might already have committed despite a lost reply.
			proved := mode == "observe" && j.HandoffProof != nil
			if deadlineReached() && !proved {
				mode = "expire"
			}
			var err error
			h, serverTime, err = e.Handoff(ctx, step.ID, mode)
			if err == nil {
				break
			}
			if ctx.Err() != nil {
				return h, ctx.Err()
			}
			var status *cloud.StatusError
			if errors.As(err, &status) && (status.Status == 400 || status.Status == 412) &&
				mode == "open" && (j.HandoffChallenge == "pairing-button" || assertionReview) && j.HandoffID == "" {
				return h, errVisualReview
			}
			if errors.As(err, &status) && status.Status == 409 {
				if mode == "expire" && deadlineReached() {
					return h, errHandoffExpired
				}
				return h, errors.Join(ErrDeviceDisconnected, err)
			}
			if !proved && mode != "expire" && transientIOError(err) && deadlineReached() {
				continue // Check whether the last observation committed.
			}
			if !transientIOError(err) || (!proved && deadlineReached()) {
				return h, fmt.Errorf("人工请求与后台同步失败（%s）：%w", mode, err)
			}
			if err := warn("与后台同步人工请求时遇到" + handoffDiagnostic(err) + "，正在使用原检查点重试。"); err != nil {
				return h, err
			}
			if err := wait(ctx, time.Second); err != nil {
				return h, err
			}
		}
		a := j.Assignment
		if h.RunID != a.Job.RunID || h.CaseID != a.Job.CaseID || h.DeviceID != a.DeviceID ||
			h.StepID != step.ID || !leaseToken.MatchString(h.RequestID) || (j.HandoffID != "" && j.HandoffID != h.RequestID) {
			return h, errors.New("cloud handoff response does not match the active checkpoint")
		}
		if j.HandoffID == "" {
			// The previous operator can decline while a successor is opening.
			// The cloud then returns the closed predecessor instead of a child.
			if mode == "open" && h.RequestID == j.HandoffPrevious && h.State == "blocked" {
				return h, errHandoffDeclined
			}
			j.HandoffID = h.RequestID
			// Use receipt time so a fast subsequent observation never falls ahead of the server.
			j.HandoffClockOffsetMs = serverTime - time.Now().UnixMilli()
			if deadline := start.Add(time.Duration(h.ExpiresAt-serverTime) * time.Millisecond).UnixMilli(); deadline < j.HandoffUntil {
				j.HandoffUntil = deadline
			}
			if err := e.Store.Save(j); err != nil {
				return h, err
			}
		}
		if operatorDecision && h.Reply != nil && h.Reply.Source == "admin" {
			switch {
			case h.State == "blocked" && h.Reply.Decision == "stopped":
				return h, errOperatorStopped
			case h.State == "completed" && h.Reply.Decision == "skipped":
				return h, errOperatorSkipped
			case !assertionReview && h.State == "completed" && h.Reply.Decision == "attested":
				return h, errOperatorAttested
			}
		}
		return h, nil
	}
	finish := func() error {
		result, err := apply("observe")
		if err != nil {
			return err
		}
		if result.State != "completed" {
			if result.State == "expired" || deadlineReached() {
				return errHandoffExpired
			}
			return fmt.Errorf("后台已关闭人工请求（%s）", result.State)
		}
		return nil
	}
	if j.HandoffChallenge == manualVerificationKind {
		return e.waitForManualVerification(ctx, session, j, apply)
	}
	if j.HandoffProof != nil {
		return finish()
	}
	if err := e.captureExternalBaseline(ctx, session, j, step); err != nil {
		return err
	}
	// Reconstruct the last transition after a Runner restart. Polls in the same
	// state do not generate extra events or advance the checkpoint.
	home, mayReturn := session.(handoffHomeSession)
	mayReturn = mayReturn && j.Assignment.Job.Recovery.Reactivate && j.Assignment.Job.Recovery.MaxAttempts > 0 && handoffOnApp(step) && j.HandoffChallenge == ""
	if mayReturn {
		probe, end := context.WithTimeout(ctx, 3*time.Second)
		home.RememberHandoffApp(probe)
		end()
	}
	var homeCheck time.Time
	away := false
	for _, event := range j.Events {
		if event.StepID == step.ID {
			switch event.Message {
			case handoffLeftApp:
				away = true
			case handoffReturned:
				away = false
			}
		}
	}
	// The journal is replayable after a lease change. Store transitions only;
	// repeated failed reads do not write events or restart the human timer.
	recoveringRead := false
	for _, event := range j.Events {
		if mark := event.HandoffRead; mark != nil && mark.RequestID == j.HandoffID {
			recoveringRead = mark.Phase == "recovering"
		}
	}
	var unreadableSince time.Time
	markRead := func(recovering bool, at time.Time) error {
		if j.HandoffID == "" || recoveringRead == recovering {
			return nil
		}
		recoveringRead = recovering
		phase, message := "waiting", "已恢复读取，手机上还没有出现完成标志，继续等待原操作。"
		if recovering {
			phase, message = "recovering", "暂时读不到手机。Runner 正在核验原步骤，这段时间计入执行耗时。"
		}
		if recovering && !progress.first.IsZero() && unreadableSince.IsZero() {
			message = "页面变化后的自动核验已开始，这段时间计入执行耗时。"
		}
		return e.appendEvent(j, protocol.Event{Kind: "recovery", StepID: step.ID, Message: message,
			HandoffRead: &protocol.HandoffRead{RequestID: j.HandoffID, Phase: phase, At: at.UnixMilli() + j.HandoffClockOffsetMs}}, false)
	}
	var nextPickerCheck, nextPickerOverlay time.Time
	pickerPending := func(probe context.Context, visible, recheck bool) error {
		if !visible && !recheck && time.Now().Before(nextPickerCheck) {
			return nil
		}
		nextPickerCheck = time.Now().Add(4 * time.Second)
		if visible {
			nextPickerCheck = time.Time{}
		}
		return e.recoverPicker(probe, session, j, step, visible, recheck, func() (bool, error) {
			h, err := apply("open")
			return h.State == "waiting" && (h.Reply == nil || h.Reply.Decision != "blocked") && !deadlineReached(), err
		})
	}
	publishOverlay := e.explicitHandoffReporter(j, step.ID)
	overlayVisible := explicitHandoffOverlay(j.Events, step.ID) != ""
	reportOverlay := func(hint string) error {
		overlayVisible = hint != ""
		return publishOverlay(hint)
	}
	var sampledLayout *HandoffLayout
	observed := func(recheck bool) (bool, error) {
		sampledLayout = nil
		if deadlineReached() {
			return false, nil
		}
		readStart := time.Now()
		deadline := time.UnixMilli(j.HandoffUntil)
		if assertionReview {
			limit := readStart.Add(12 * time.Second)
			if limit.Before(deadline) {
				deadline = limit
			}
		}
		probe, cancel := context.WithDeadline(ctx, deadline)
		defer cancel()
		var done bool
		var err error
		if j.HandoffChallenge != "" {
			// A dialog may obscure otherwise readable controls. Its disappearance
			// only completes the intervention; the original step is checked next.
			inspectPicker := j.HandoffChallenge == "picker" && (recheck || !time.Now().Before(nextPickerOverlay))
			if inspectPicker {
				nextPickerOverlay = time.Now().Add(time.Minute)
			}
			done, err = challengeCleared(probe, session, j, inspectPicker, func(c context.Context, visible bool) error {
				return pickerPending(c, visible, recheck)
			}, reportOverlay)
		} else {
			done, sampledLayout, err = e.observeHandoffFrame(probe, session, j, step, reportOverlay)
			if mayReturn && !done && errors.Is(err, ErrUIUnavailable) {
				if fg := verifyForeground(probe, session, j.Assignment.Job.AppID); errors.Is(fg, ErrAppNotForeground) {
					err = fg
				}
			}
		}
		switch {
		case ctx.Err() == nil && (transientIOError(err) || errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost)):
			if unreadableSince.IsZero() {
				unreadableSince = readStart
			}
			if clockErr := markRead(true, unreadableSince); clockErr != nil {
				return false, clockErr
			}
		case !done && (err == nil || errors.Is(err, ErrAppNotForeground)):
			unreadableSince = time.Time{}
			if clockErr := markRead(!progress.first.IsZero() && err == nil, time.Now()); clockErr != nil {
				return false, clockErr
			}
		}
		if deadlineReached() {
			return false, nil
		}
		if errors.Is(err, ErrAppNotForeground) {
			if !away {
				away = true
				return false, e.append(j, "warning", step.ID, handoffLeftApp, false)
			}
			return false, nil
		}
		if err == nil && away {
			// Some phones still report the underlying application while locked.
			// Confirm unlock and foreground together before recording a return.
			if screen, ok := session.(interface {
				IsLocked(context.Context) (bool, error)
			}); ok {
				var locked bool
				locked, err = screen.IsLocked(probe)
				if err == nil && locked {
					return false, nil
				}
				if err == nil {
					err = verifyForeground(probe, session, j.Assignment.Job.AppID)
					if errors.Is(err, ErrAppNotForeground) {
						return false, nil
					}
				}
			} else if !done {
				return false, nil
			}
			if err == nil {
				if j.HandoffHomeAttempt {
					j.HandoffHomeArrived = true
				}
				if err := e.append(j, "recovery", step.ID, handoffReturned, false); err != nil {
					return false, err
				}
				away = false
			}
		}
		if ctx.Err() == nil && errors.Is(err, ErrSessionLost) {
			if reportErr := warn("设备自动化会话无响应或已结束，正在从当前人工步骤重新连接。"); reportErr != nil {
				return false, reportErr
			}
		}
		if ctx.Err() == nil && transientIOError(err) && !errors.Is(err, ErrDeviceDisconnected) && !errors.Is(err, ErrSessionLost) {
			return false, warn("核对手机上的完成条件时遇到" + handoffDiagnostic(err) + "，继续等待并自动复查。")
		}
		if err != nil {
			return false, fmt.Errorf("核对手机上的完成条件失败：%w", err)
		}
		if done && j.HandoffID != "" {
			if err := ctx.Err(); err != nil {
				return false, err
			}
			observedAt := time.Now().UnixMilli()
			if observedAt >= j.HandoffUntil {
				return false, nil
			}
			if j.HandoffActionEvidence == "start" {
				atEnd, err := handoffActionFrame(probe, session, j, step, nil)
				if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
					return false, err
				}
				// A late corroborating frame cannot upgrade the earlier state
				// receipt. When it is timely, record the time it actually finished.
				if transitionAt := time.Now().UnixMilli(); atEnd && transitionAt < j.HandoffUntil {
					j.HandoffActionEvidence, observedAt = "transition", transitionAt
				}
			}
			j.HandoffProof = &protocol.HandoffObservation{RequestID: j.HandoffID, ObservedAt: observedAt + j.HandoffClockOffsetMs}
			if err := e.Store.Save(j); err != nil {
				return false, err
			}
		}
		return done, nil
	}
	guidance := handoffReviewTimer{}
	_, supportsLayout := session.(layoutReader)
	var nextIdleRead time.Time
	woken := false
	for ctx.Err() == nil {
		wasAway := away
		var opened *protocol.Handoff
		if assertionReview || j.HandoffChallenge != "" && j.HandoffID == "" {
			initial, err := apply("open")
			if err != nil {
				return err
			}
			if initial.State == "completed" {
				return errChallengeUnverified
			}
			if initial.State == "expired" || deadlineReached() {
				return errHandoffExpired
			}
			if initial.State == "blocked" {
				if initial.Reply != nil && initial.Reply.Decision == "blocked" {
					return errHandoffDeclined
				}
				return errors.New("后台已关闭这次人工请求")
			}
			opened = &initial
		}
		var visible bool
		var observationErr error
		idle := assertionReview || (supportsLayout && step.Action == "handoff" && j.HandoffChallenge == "" &&
			!away && !recoveringRead && progress.first.IsZero() && !j.HandoffNavigation)
		samplePhone := !idle || woken || !time.Now().Before(nextIdleRead)
		if samplePhone && (!assertionReview || opened.RecheckRevision <= j.HandoffViewRevision) {
			visible, observationErr = observed(false)
			delay := 15 * time.Second
			if nextIdleRead.IsZero() || overlayVisible {
				delay = time.Second
			} else if sampledLayout != nil {
				// The same phone read covers both completion and monitoring.
				delay = 5 * time.Second
			}
			nextIdleRead = time.Now().Add(delay)
		}
		var next *HumanChallenge
		successor := j.HandoffID != "" && errors.As(observationErr, &next)
		if observationErr != nil && !successor && (ctx.Err() != nil || j.HandoffID != "" || j.HandoffActionEvidence == "before-open" || !errors.Is(observationErr, ErrSessionLost)) {
			return observationErr
		}
		if visible {
			return finish()
		}
		var status protocol.Handoff
		var err error
		if opened != nil {
			status = *opened
		} else {
			status, err = apply("open")
			if err != nil {
				return err
			}
		}
		// A previous observe RPC may have committed immediately before a crash
		// or a lost response. Its matching request already holds phone proof.
		if status.State == "completed" {
			if j.HandoffChallenge != "" {
				return errChallengeUnverified
			}
			return nil
		}
		if status.State == "expired" || deadlineReached() {
			return errHandoffExpired
		}
		if status.State == "blocked" {
			if status.Reply != nil && status.Reply.Decision == "blocked" {
				return errHandoffDeclined
			}
			return fmt.Errorf("后台已关闭人工请求（%s）", status.State)
		}
		if !unreadableSince.IsZero() {
			if err := markRead(true, unreadableSince); err != nil {
				return err
			}
		}
		// An unavailable reader can still leave a durable waiting request.
		// Reconnection will recheck the same condition and deadline.
		blocked := status.Reply != nil && status.Reply.Decision == "blocked"
		if observationErr != nil && !(successor && blocked) {
			return observationErr
		}
		freshRecheck := status.RecheckRevision > j.HandoffViewRevision
		if freshRecheck {
			guidance.verifications, guidance.nextVerification = 0, time.Time{}
			j.HandoffViewRevision = status.RecheckRevision
			j.HandoffViews = nil
			if j.HandoffHomeArrived {
				j.HandoffHomeAttempt, j.HandoffHomeArrived = false, false
			}
			if j.HandoffNavArrived {
				j.resetHandoffNavigation()
			}
			if err := e.Store.Save(j); err != nil {
				return err
			}
		}
		newReply := status.Reply != nil && !guidance.replied
		if newReply {
			guidance.replied = true
		}
		if newReply || freshRecheck {
			visible, err = observed(freshRecheck || newReply)
			if assertionReview {
				nextIdleRead = time.Now().Add(15 * time.Second)
			}
			if err != nil && !(blocked && errors.As(err, &next)) {
				return err
			}
			if visible {
				return finish()
			}
		}
		if blocked {
			status, err = apply("expire")
			if err != nil {
				return err
			}
			if status.State == "completed" {
				if j.HandoffChallenge != "" {
					return errChallengeUnverified
				}
				return nil
			}
			if status.State != "waiting" {
				return errHandoffDeclined
			}
		}
		if away && mayReturn && !j.HandoffHomeAttempt && (freshRecheck || wasAway && time.Now().After(homeCheck)) {
			homeCheck = time.Now().Add(8 * time.Second)
			if err := e.checkHandoffHome(ctx, j, step, home); err != nil {
				return err
			}
		}
		if j.HandoffNavSent != "" && !j.HandoffNavArrived && (freshRecheck || guidance.verifyDue(time.Now())) {
			if err := e.confirmHandoffNavigation(ctx, session, j, step); err != nil {
				return err
			}
		}
		if !overlayVisible && e.HandoffVision != nil && step.Action == "handoff" && j.HandoffChallenge == "" && status.State == "waiting" && !away &&
			guidance.due(time.Now(), wasAway || freshRecheck || newReply) {
			verifyRequest := func(c context.Context) (bool, error) {
				if c.Err() != nil || deadlineReached() {
					return false, nil
				}
				h, err := apply("open")
				return err == nil && h.State == "waiting" && h.RecheckRevision == j.HandoffViewRevision && (h.Reply == nil || h.Reply.Decision != "blocked"), err
			}
			// Visual review can take time. Subsequent monitoring needs a fresh tree.
			sampledLayout = nil
			if err := e.reviewHandoff(ctx, session, j, step, &guidance, verifyRequest); err != nil {
				return err
			}
		}
		if !overlayVisible && (samplePhone || freshRecheck || newReply) && !away && status.State == "waiting" && step.Action == "handoff" && j.HandoffChallenge == "" {
			if err := progress.check(ctx, e, session, j, step, sampledLayout, time.Now(), freshRecheck || newReply, func(recovering bool, at time.Time) error {
				if recovering || unreadableSince.IsZero() {
					return markRead(recovering, at)
				}
				return nil
			}, func() bool {
				h, err := apply("open")
				return err == nil && h.State == "waiting" && h.RecheckRevision == j.HandoffViewRevision && (h.Reply == nil || h.Reply.Decision != "blocked") && !deadlineReached()
			}); err != nil {
				return err
			}
		}
		woken, err = waitHandoffSignal(ctx, e.ScreenChanged, min(time.Second, time.Until(time.UnixMilli(j.HandoffUntil))))
		if err != nil {
			return err
		}
	}
	return ctx.Err()
}

// The planner can name the new value in the assertion immediately following a tap.
// Both a live tap and a recovered intent use that same immutable condition.
func tapExpectedText(j *Journal, step protocol.Step) *string {
	if step.Action == "typeText" {
		return step.ExpectedText
	}
	if step.After != nil && j.Checkpoint+1 < len(j.Assignment.Job.Steps) {
		next := j.Assignment.Job.Steps[j.Checkpoint+1]
		if next.Action == "assertText" && next.Target == *step.After {
			return next.ExpectedText
		}
	}
	return nil
}

func (e Executor) executeStep(ctx context.Context, session Session, j *Journal, step protocol.Step, resultContext func() context.Context) error {
	if step.Action == "handoff" {
		return e.handoff(ctx, session, j, step)
	}
	timeout := time.Duration(step.TimeoutMs) * time.Millisecond
	if timeout <= 0 || timeout > 5*time.Minute {
		return errors.New("invalid step timeout")
	}
	app := j.Assignment.Job.AppID
	recovery := stepRecovery{executor: e, journal: j, step: step, session: session}
	switch step.Action {
	case "wait", "assertVisible", "assertText":
		_, err := recovery.find(ctx, timeout, step.ExpectedText, false)
		return err
	case "tap", "typeText":
		writer, supportsInput := session.(interface {
			TypeText(context.Context, string, string) error
		})
		input := step.Action == "typeText"
		if input && (!supportsInput || step.ExpectedText == nil || *step.ExpectedText == "" || step.After == nil) {
			return errors.New("当前设备无法执行或核对这项文字输入")
		}
		element, err := recovery.find(ctx, timeout, nil, true)
		if err != nil {
			return err
		}
		expected := tapExpectedText(j, step)
		if step.After != nil {
			before, stop := context.WithTimeout(ctx, timeout)
			proof, err := readProof(before, session, app, *step.After, expected, input)
			stop()
			if err != nil && !(input && errors.Is(err, errTextMismatch)) {
				return err
			}
			if proof != nil && step.Permission != nil && permissionOutcomeContradicted(step, proof) {
				// A persistent status control showing the opposite choice is
				// a verified before-state, even though the control already exists.
				proof = nil
			}
			if proof != nil && step.Permission != nil && step.Permission.RequirePrompt {
				return errPermissionNotObserved
			}
			if proof != nil && input {
				return errors.New("输入前已存在相同文字，无法验证本次输入")
			}
			if proof != nil {
				return errPreexistingTapProof
			}
		}
		if step.Picker != nil {
			j.PickerRecovery = pickerBaseline(ctx, session, element.Text, step.Picker.Kind)
		}
		actionCtx, stop := context.WithTimeout(ctx, timeout)
		defer stop()
		if err := e.tapOverlay(actionCtx, session, j, protocol.Step{ID: step.ID}); err != nil {
			return err
		}
		if err := verifyForeground(actionCtx, session, app); err != nil {
			return err
		}
		// Finding the original control supersedes any unanswered visual query.
		j.VisualRecovery.AwaitingDecision = false
		j.PendingTapProof = step.After != nil
		j.PendingStep = step.ID
		if err := e.Store.Save(j); err != nil {
			return err
		}
		var focusReceipt func(context.Context) bool
		if input {
			if err := writer.TypeText(actionCtx, element.Ref, *step.ExpectedText); err != nil {
				return err
			}
		} else {
			tapper, canReadFocus := session.(interface {
				TapWithFocusReceipt(context.Context, string, protocol.Locator) (func(context.Context) bool, error)
			})
			if canReadFocus && step.After != nil && expected == nil && step.Permission == nil && step.Picker == nil && step.ExternalCompletion == nil {
				focusReceipt, err = tapper.TapWithFocusReceipt(actionCtx, element.Ref, *step.After)
			} else {
				err = session.Tap(actionCtx, element.Ref)
			}
			if err != nil {
				return errors.Join(errAmbiguousTap, err)
			}
		}
		if step.After != nil {
			ctx = resultContext()
			err := e.verifyReceipt(ctx, session, j, step, input, nil)
			if focusReceipt != nil && ctx.Err() == nil && !errors.Is(err, ErrDeviceDisconnected) && !errors.Is(err, ErrAppNotForeground) &&
				(interruptedPageRead(err) || errors.Is(err, ErrSessionLost) || errors.Is(err, context.DeadlineExceeded)) && focusReceipt(ctx) {
				return e.append(j, "recovery", step.ID, "控件暂时读不到，已在目标输入框内从屏幕核实闪烁光标。", false)
			}
			return err
		}
		if err := e.tapOverlay(actionCtx, session, j, step); err != nil {
			return err
		}
		if err := verifyForeground(actionCtx, session, app); err != nil {
			return errors.Join(errAmbiguousTap, err)
		}
		return nil
	default:
		return fmt.Errorf("unsupported step action %q", step.Action)
	}
}

func pendingReview(j *Journal) *protocol.Result {
	message := "The effect of the last tap could not be verified."
	if !j.PendingAlert && j.PendingStep != "" && j.Checkpoint < len(j.Assignment.Job.Steps) && j.Assignment.Job.Steps[j.Checkpoint].Action == "typeText" {
		message = "文字输入结果尚未核实，已停止，避免重复输入。"
	} else if j.PendingAlert {
		message = "The outcome of the dialog action could not be verified."
	} else if j.PendingTapProof {
		message = "未能核实点击后的预期变化，业务结果待核对。为避免重复操作，Runner 未重试点击。"
	}
	return &protocol.Result{Verdict: "needs-review", StepID: j.PendingStep, Message: message}
}

// A scoped frame can check for overlays and match the result in the same read.
// Some rendered pages expose their content only on that first complete frame.
func (e Executor) verifyTapReceipt(ctx context.Context, session Session, j *Journal, step protocol.Step, unique bool, times *verificationTimes) error {
	window := time.Duration(step.TimeoutMs) * time.Millisecond
	expected := tapExpectedText(j, step)
	overlay := func(label string) error {
		return times.read(ctx, window, label, func(probe context.Context) error {
			return e.tapOverlay(probe, session, j, step)
		})
	}
	read := func(observe func(context.Context) (*Element, error)) error {
		probe, cancel := context.WithTimeout(ctx, window)
		defer cancel()
		_, err := pollProof(probe, func() (*Element, error) {
			start := time.Now()
			found, err := observe(probe)
			times.add("点击结果读取", start, err)
			return found, err
		})
		return err
	}
	if reader, ok := session.(assertionReader); ok {
		err := read(func(probe context.Context) (*Element, error) {
			elements, err := reader.ReadAssertion(probe, *step.After)
			if err != nil {
				return nil, err
			}
			return matchingElement(elements, expected, unique)
		})
		if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) || ctx.Err() != nil {
			return errors.Join(errAmbiguousTap, err, ctx.Err())
		}
		if !errors.Is(err, ErrSeparateObservation) && !errors.Is(err, ErrAppNotForeground) {
			if err != nil {
				return errors.Join(errAmbiguousTap, err)
			}
			return overlay("读取后检查弹窗")
		}
	}
	if err := overlay("读取前检查弹窗"); err != nil {
		return err
	}
	err := read(func(probe context.Context) (*Element, error) {
		return observeTarget(probe, session, j.Assignment.Job.AppID, *step.After, expected, unique)
	})
	if err != nil {
		return errors.Join(errAmbiguousTap, err)
	}
	return overlay("读取后检查弹窗")
}

func (e Executor) recheckPendingTap(ctx context.Context, session Session, j *Journal) (bool, error) {
	if !j.PendingTapProof {
		return false, nil
	}
	step := j.Assignment.Job.Steps[j.Checkpoint]
	var times verificationTimes
	err := e.verifyReceipt(ctx, session, j, step, true, &times)
	if interruptedPageRead(err) && ctx.Err() == nil {
		err = e.verifyReceipt(ctx, session, j, step, true, &times)
	}
	if saveErr := times.publish(e, j, step.ID); saveErr != nil {
		return false, errors.Join(err, saveErr)
	}
	// A declared navigation has no business effect to reconcile. Release the
	// device only after a live read in the approved app rules out a system prompt.
	if _, canCheckAlerts := session.(alertSession); canCheckAlerts && step.Purpose == "navigation" && step.Action == "tap" && !step.RepeatSafe && step.ExternalCompletion == nil &&
		step.Permission == nil && step.Picker == nil && j.HandoffChallenge == "" && !j.PendingAlert && !j.VisualRecovery.Pending && missingProof(err) && ctx.Err() == nil {
		check, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if scopeErr := e.tapOverlay(check, session, j, protocol.Step{ID: step.ID}); scopeErr != nil {
			return false, scopeErr
		}
		if scopeErr := verifyForeground(check, session, j.Assignment.Job.AppID); scopeErr != nil {
			return false, scopeErr
		}
		return false, errNavigationUnverified
	}
	return err == nil, err
}

func (e Executor) start(j *Journal) error {
	// Startup failures can precede the first successful opening of the case.
	for _, event := range j.Events {
		if event.Diagnostic == nil || event.Kind != "warning" {
			return nil
		}
	}
	return e.append(j, "started", "", "Started executing the case.", false)
}

// Execute returns nil when the run must remain resumable after cancellation.
func (e Executor) Execute(ctx context.Context, session Session, j *Journal) (*protocol.Result, error) {
	if err := e.start(j); err != nil {
		return nil, err
	}
	if mode := windowCheckMode(j.Assignment.Job); mode != "" && j.Checkpoint == 0 {
		return e.readWindow(ctx, session, j, mode)
	}
	setup, preparesSteps := session.(interface {
		PrepareStep(context.Context, protocol.Step) error
	})
	startCheckpoint := j.Checkpoint
	branched := hasBusinessBranch(j.Assignment.Job.Steps)
	for _, step := range j.Assignment.Job.Steps[j.Checkpoint:] {
		if ctx.Err() != nil {
			return nil, nil
		}
		if branched {
			if skip, err := branchDisposition(j); err != nil {
				return &protocol.Result{Verdict: "inconclusive", StepID: step.ID, Message: err.Error()}, nil
			} else if skip {
				if err := e.appendEvent(j, protocol.Event{Kind: "step", StepID: step.ID, CompletionSource: "branch-not-taken", Message: "本次选择了另一条路径。"}, true); err != nil {
					return nil, err
				}
				continue
			}
			if step.Action == "branch" {
				result, err := e.chooseBranch(ctx, session, j, step)
				if ctx.Err() != nil {
					return nil, nil
				}
				if result != nil || err != nil {
					return result, err
				}
				continue
			}
		}
		wasPending := j.PendingStep != ""
		phase := "execute"
		external, err := e.externalStepCompleted(ctx, session, j, step)
		if !external && err == nil {
			if preparesSteps && j.HandoffChallenge == "" && j.HandoffProof == nil {
				err = setup.PrepareStep(ctx, step)
			}
			if err == nil {
				err = e.guidedStep(ctx, session, j, step)
			} else {
				phase = "prepare"
			}
		}
		if errors.Is(err, errOperatorStopped) {
			return &protocol.Result{Verdict: "inconclusive", StepID: step.ID, Message: errOperatorStopped.Error()}, nil
		}
		if errors.Is(err, errOperatorSkipped) || errors.Is(err, errOperatorAttested) {
			source := "operator-confirmed"
			if errors.Is(err, errOperatorSkipped) {
				source = "operator-skipped"
			}
			if appendErr := e.appendEvent(j, protocol.Event{Kind: "step", StepID: step.ID, Message: err.Error(), CompletionSource: source}, true); appendErr != nil {
				return nil, appendErr
			}
			continue
		}
		alreadyOpen := err == errNavigationAlreadyOpen
		if err != nil && !alreadyOpen {
			if ctx.Err() == nil && !errors.Is(err, ErrDeviceDisconnected) {
				_ = e.failureWarning(j, step.ID, phase, err, "")
			}
			if (errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected)) && (j.PendingStep == "" || j.PendingTapProof) {
				return nil, err
			}
			if j.HandoffChallenge != "" && ctx.Err() != nil {
				return nil, nil
			}
			if ctx.Err() != nil && j.PendingStep == "" {
				return nil, nil
			}
			result := &protocol.Result{Verdict: "blocked", StepID: step.ID, Message: "Could not verify the specified UI state."}
			if phase == "prepare" {
				result.Message = "自动化会话准备未完成：" + shortText(err.Error(), 300)
			}
			if errors.Is(err, ErrAppNotForeground) {
				result.Message = "目标应用已离开前台，未能在本步骤的恢复次数内重新核实页面。"
			}
			if errors.Is(err, errVisualUnavailable) {
				result.Message = errVisualUnavailable.Error()
			}
			if errors.Is(err, ErrUIUnavailable) || errors.Is(err, context.DeadlineExceeded) {
				result.Message = "控件读取不可用或超时，无法核实当前页面。"
			}
			if errors.Is(err, errPreexistingTapProof) {
				result.Message = errPreexistingTapProof.Error()
			}
			if step.Action == "handoff" || j.HandoffChallenge != "" {
				result.Message = shortText(fmt.Sprintf("人工步骤未完成：%v", err), 360)
			}
			var challenge *HumanChallenge
			if errors.As(err, &challenge) {
				result.Message = challenge.Error()
			}
			var mismatch *handoffMismatch
			if errors.As(err, &mismatch) {
				result.Verdict, result.Message, result.Screenshot = "inconclusive", mismatch.message, mismatch.image
				if err := e.reviewFollowingAssertions(ctx, session, j); err != nil {
					return nil, err
				}
			} else if errors.Is(err, errPermissionNotObserved) || errors.Is(err, errPermissionChoiceUnverified) || errors.Is(err, errVisualReview) {
				result.Verdict, result.Message = "inconclusive", err.Error()
			} else if j.HandoffChallenge == assertionReviewKind && errors.Is(err, errHandoffExpired) {
				result.Verdict, result.Message = "inconclusive", "人工等待已到期，原断言仍未核实。"
			} else if errors.Is(err, errBusinessReview) {
				result.Verdict, result.Message = "needs-review", err.Error()
			} else if errors.Is(err, errNavigationUnverified) {
				result.Message = err.Error()
			} else if j.HandoffChallenge == manualVerificationKind {
				result.Verdict, result.Message = "needs-review", "人工核对尚未完成。"+shortText(err.Error(), 270)
			} else if j.PendingStep != "" {
				result = pendingReview(j)
				if errors.Is(err, errHandoffDeclined) {
					result.Message = errHandoffDeclined.Error() + result.Message
				}
			} else if errors.Is(err, errExternalEvidence) || errors.Is(err, errChallengeUnverified) || (j.HandoffChallenge != "" && errors.Is(err, errPreexistingTapProof)) {
				result.Verdict, result.Message = "needs-review", err.Error()
			} else if j.VisualRecovery.Pending {
				result.Verdict, result.Message = "needs-review", "中断前已记录导航操作，未能核实原步骤的目标，请人工确认。"
			} else if diagnostic, advice := classifyFailure(j.Assignment.Job.Platform, phase, err); diagnostic != nil && diagnostic.Code == "helper-occupied" {
				result.Message = advice
			} else if phase == "execute" && j.HandoffChallenge == "" && errors.Is(err, ErrPageContentUnavailable) &&
				(step.Action == "wait" || step.Action == "assertText" || step.Action == "assertVisible") {
				result.Verdict, result.Message = "inconclusive", "只读到页面容器，无法核实预期控件。"
			} else if errors.Is(err, errMissing) && step.Action != "handoff" {
				result.Verdict = "failed"
				result.Message = "已读取目标应用的控件，未找到符合该步骤预期的结果。"
			}
			if e.Screenshots && ctx.Err() == nil && step.Action != "handoff" && j.HandoffChallenge == "" && challenge == nil {
				captureResultEvidence(ctx, session, j.Assignment.Job, step, result, phase == "execute" && j.PendingStep == "" && !j.VisualRecovery.Pending)
			}
			return result, nil
		}
		if source, ok := session.(interface{ TakeHelperRecoveryNote() string }); ok && preparesSteps {
			if note := strings.TrimSpace(source.TakeHelperRecoveryNote()); note != "" {
				if err := e.append(j, "recovery", step.ID, shortText(note, 360), false); err != nil {
					return nil, err
				}
			}
		}
		message := "Step completed."
		if external {
			message = "原步骤允许核对状态。人工等待前此结果尚未出现，现已在同一页面单独核实，Runner 未再次点按。"
		} else if alreadyOpen {
			message = errNavigationAlreadyOpen.Error()
		} else if step.Action == "typeText" {
			message = "已在目标页面逐字核对输入结果。"
		} else if wasPending {
			message = "已核对中断点击后出现的预期界面。"
		} else if j.HandoffChallenge != "" {
			message = "已在人工处理后重新核对原步骤的预期结果。"
		} else if step.Action == "handoff" {
			message = "已在目标应用核实人工接手的预期结果。"
		} else if step.Action == "tap" && step.After != nil {
			message = "点击后已核对预期界面变化。"
		} else if step.Action == "tap" {
			message = "设备已返回点击回执。此步骤未指定点击后的验证条件，业务效果待核实。"
		}
		event := protocol.Event{Kind: "step", StepID: step.ID, Message: message}
		if j.HandoffChallenge == manualVerificationKind {
			event.Message = "操作员已在手机上核对约定结果，从原步骤继续。"
			event.CompletionSource = "operator-confirmed"
		} else if step.Action == "handoff" && step.VerifyAction {
			if j.HandoffActionEvidence == "transition" {
				event.CompletionSource, event.Message = "observed-transition", "Runner 已在交接前核实约定起点，接手后核实了本次操作的状态变化。"
			} else {
				event.Message = handoffStateOnly
			}
		} else if external {
			event.CompletionSource = "observed-state"
		}
		if err := e.appendEvent(j, event, true); err != nil {
			return nil, err
		}
	}
	result := completedCaseResult(j)
	job := j.Assignment.Job
	if e.Screenshots && job.PublicDocumentScreenshot != nil && startCheckpoint < len(job.Steps) && result.Verdict == "passed" {
		last := job.Steps[len(job.Steps)-1]
		if last.Action != "tap" && canCaptureDocument(job, last) {
			captureResultEvidence(ctx, session, job, last, result, true)
		}
	}
	return result, nil
}

func completedCaseResult(j *Journal) *protocol.Result {
	restarted := false
	for _, event := range j.Events {
		switch event.AppProcess {
		case "crashed":
			return &protocol.Result{Verdict: "failed", StepID: event.StepID, Message: "Android 系统确认目标应用在执行期间崩溃。Runner 已恢复应用并完成后续步骤。"}
		case "restarted":
			restarted = true
		}
	}
	for _, event := range j.Events {
		if event.CompletionSource == "operator-skipped" {
			return &protocol.Result{Verdict: "inconclusive", StepID: event.StepID, Message: errOperatorSkipped.Error()}
		}
	}
	// Include completed checkpoints after a restart. An unrelated later
	// assertion cannot supply missing evidence for a particular tap.
	for _, step := range j.Assignment.Job.Steps {
		if (step.VerifyAction || (step.Action == "tap" && step.After == nil)) && slices.ContainsFunc(j.Events, func(e protocol.Event) bool { return e.StepID == step.ID && e.CompletionSource == "branch-not-taken" }) {
			continue
		}
		if step.Action == "handoff" && step.VerifyAction {
			verified := slices.ContainsFunc(j.Events, func(event protocol.Event) bool {
				return event.Kind == "step" && event.StepID == step.ID && event.CompletionSource == "observed-transition"
			})
			if !verified {
				for _, event := range j.Events {
					if event.StepID == step.ID && event.CompletionSource == "operator-confirmed" {
						return &protocol.Result{Verdict: "inconclusive", StepID: step.ID, Message: "测试员确认本步完成，用例要求的本次操作经过仍缺少设备证据。"}
					}
				}
				return &protocol.Result{Verdict: "inconclusive", StepID: step.ID, Message: handoffStateOnly}
			}
		}
		if step.Action == "tap" && step.After == nil {
			return &protocol.Result{
				Verdict: "blocked", StepID: step.ID,
				Message: "已收到点击回执，但该步骤未配置点击后的验证条件，业务结果未核实。",
			}
		}
	}
	if restarted {
		return &protocol.Result{Verdict: "passed", Message: "业务步骤通过。执行期间 Android 应用进程曾退出，Runner 已恢复应用并继续验证。"}
	}
	return &protocol.Result{Verdict: "passed", Message: "All steps completed."}
}
