package runner

import (
	"context"
	"errors"
	"regexp"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

var windowCheckID = regexp.MustCompile("^ios-wda-check-[a-f0-9]{32}$")

func windowCheckMode(job protocol.Job) string {
	if job.Platform != protocol.IOS || !windowCheckID.MatchString(job.RunID) || len(job.Steps) != 1 {
		return ""
	}
	step := job.Steps[0]
	if step.ID != "read-window" || step.Action != "assertVisible" || step.Target != (protocol.Locator{Using: "class name", Value: "XCUIElementTypeWindow"}) {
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
