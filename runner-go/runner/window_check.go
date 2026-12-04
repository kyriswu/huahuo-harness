package runner

import (
	"context"
	"errors"
	"regexp"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

var targetWindowLocator = protocol.Locator{Using: "class name", Value: "XCUIElementTypeWindow"}

var windowCheckID = regexp.MustCompile("^ios-wda-check-[a-f0-9]{32}$")

func windowCheckMode(job protocol.Job) string {
	if job.Platform != protocol.IOS || !windowCheckID.MatchString(job.RunID) || len(job.Steps) != 1 {
		return ""
	}
	step := job.Steps[0]
	if step.ID != "read-window" || step.Action != "assertVisible" || step.Target != targetWindowLocator {
		return ""
	}
	switch job.CaseID {
	case "ios-wda-check-current":
		return "current"
	case "ios-wda-check-usb":
		return "wired"
	case "ios-wda-check-wifi":
		return "wifi"
	}
	return ""
}

func (e Executor) readWindow(ctx context.Context, session Session, j *Journal, mode string) (*protocol.Result, error) {
	job := j.Assignment.Job
	step := job.Steps[0]
	blocked := func(message string) (*protocol.Result, error) {
		return &protocol.Result{Verdict: "blocked", StepID: step.ID, Message: message}, nil
	}
	proof, ok := session.(interface {
		ConfirmWindowTransport(context.Context) (string, error)
	})
	if !ok {
		return blocked("当前会话无法核实 iPhone 读窗使用的连接。")
	}
	read, stop := context.WithTimeout(ctx, 5*time.Second)
	element, err := observeTarget(read, session, job.AppID, step.Target, nil, false)
	stop()
	if ctx.Err() != nil {
		return nil, nil
	}
	if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
		return nil, err
	}
	if errors.Is(err, ErrAppNotForeground) {
		return blocked("请在 iPhone 上打开测试应用并留在前台，然后重试读窗。")
	}
	if err != nil || element == nil {
		_ = e.failureWarning(j, step.ID, "execute", err, "")
		return blocked("WDA 未能读到测试应用的可见窗口。")
	}
	transport, err := proof.ConfirmWindowTransport(ctx)
	if ctx.Err() != nil {
		return nil, nil
	}
	if err != nil || (transport != "wired" && transport != "wifi") || (mode != "current" && mode != transport) {
		return blocked("窗口已读取，未能在读取前后核实同一条指定连接。请确认 iPhone 与 Mac 的连接后重试。")
	}
	event := protocol.Event{Kind: "step", StepID: step.ID, Message: "已读取测试应用窗口，读取前后的 iPhone 隧道一致。", Transport: transport}
	if err := e.appendEvent(j, event, true); err != nil {
		return nil, err
	}
	return completedCaseResult(j), nil
}

// The signed WDA process can inherit the open context for its lifetime.
// Stop the deadline timer after positive proof and let the owner cancel it
// only after the recovered session has finished running the original case.
func openRecoveredWindow(ctx context.Context, until int64, appID string, open func(context.Context) (Session, error), report func(error)) (Session, context.CancelFunc, error) {
	live, cancel := context.WithCancel(ctx)
	timer := time.AfterFunc(time.Until(time.UnixMilli(until)), cancel)
	session, err := open(live)
	if err == nil {
		err = waitForRecoveredWindow(live, session, appID, report)
	}
	timerStopped := timer.Stop()
	if err == nil && (!timerStopped || live.Err() != nil || time.Now().UnixMilli() >= until) {
		err = context.DeadlineExceeded
	}
	if err != nil {
		cancel()
		if session != nil {
			closeWindowSession(session)
		}
		return nil, nil, err
	}
	return session, cancel, nil
}

func closeWindowSession(session Session) {
	cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	_ = session.Close(cleanup)
}

// Wait on the live, device-bound session. A successful WDA status request or
// a visible window owned by SpringBoard/another app cannot satisfy this gate.
func waitForRecoveredWindow(ctx context.Context, session Session, appID string, report func(error)) error {
	for ctx.Err() == nil {
		read, stop := context.WithTimeout(ctx, 30*time.Second)
		window, err := observeTarget(read, session, appID, targetWindowLocator, nil, false)
		stop()
		if err == nil && window != nil {
			return nil
		}
		if wdaRecoveryReason(err) != "" {
			report(err)
		} else if err != nil && !errors.Is(err, ErrAppNotForeground) && !errors.Is(err, ErrUIUnavailable) {
			return err
		}
		if err := wait(ctx, time.Second); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func expiredWindowRecovery(j *Journal) *protocol.Result {
	if j.WindowRecoveryUntil == 0 || time.Now().UnixMilli() < j.WindowRecoveryUntil || j.Checkpoint >= len(j.Assignment.Job.Steps) {
		return nil
	}
	if result := expiredUnreachableHandoff(j); result != nil {
		return result
	}
	if j.PendingStep != "" {
		return pendingReview(j)
	}
	return &protocol.Result{Verdict: "blocked", StepID: j.Assignment.Job.Steps[j.Checkpoint].ID,
		Message: "恢复期限内未能读到目标 App 的可见窗口，已停在保存的步骤。请确认设备连接并将测试 App 放到前台。"}
}
