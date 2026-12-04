package runner

import (
	"errors"
	"regexp"
	"slices"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const maxCaseDiagnostics = 16

var evidenceIDPattern = regexp.MustCompile(`^[A-Za-z0-9-]{1,80}$`)
var nativeErrorPattern = regexp.MustCompile(`^(?:NSPOSIXErrorDomain|NSURLErrorDomain|NSMachErrorDomain|DVTDeviceErrorDomain|com\.apple\.dt\.CoreDeviceError|FBSOpenApplicationErrorDomain|XCTHTestOperationCoordinatorErrorDomain):-?[0-9]{1,7}$`)
var wdaSignals = []string{
	"testmanager-connected", "proxy-listening", "runner-started", "proxy-handled", "channel-refused", "ide-disconnected", "exit-74",
	"coredevice-wifi-after-exit", "coredevice-wired-after-exit", "coredevice-tunnel-down-after-exit",
	"mac-vpn-active-after-exit", "mac-vpn-inactive-after-exit", "host-transport-error",
}

var wdaRouteSignals = []string{"mac-network-change", "device-route-unknown", "device-usb", "device-wifi", "device-offline", "device-tunnel-changed", "xctest-launch", "xctest-launch-usb", "xctest-launch-wifi"}

// The iOS driver supplies only classified, bounded labels, never raw WDA payloads.
func wdaRecoveryReason(err error) string {
	var unavailable interface{ WDARecoveryReason() string }
	if errors.As(err, &unavailable) {
		return unavailable.WDARecoveryReason()
	}
	return ""
}

func classifyFailure(platform, stage string, err error) (*protocol.Diagnostic, string) {
	if err == nil {
		return nil, ""
	}
	d := &protocol.Diagnostic{Component: "runner", Stage: stage}
	var wda interface{ WDADiagnostic() (string, []string) }
	var android interface {
		error
		AndroidDiagnosticCode() string
	}
	reason := wdaRecoveryReason(err)
	var message string
	switch {
	case platform == protocol.IOS && reason != "":
		d.Code, message = "session-lost", reason
	case platform == protocol.IOS && errors.As(err, &wda):
		d.Component, d.Code, message = "wda", "xctest-exit-74", "XCTest 控制会话未建立，WDA 退出 74。"
		id, signals := wda.WDADiagnostic()
		if evidenceIDPattern.MatchString(id) {
			d.EvidenceID = id
		}
		for _, s := range wdaSignals {
			if slices.Contains(signals, s) {
				d.Signals = append(d.Signals, s)
			}
		}
		var trail interface {
			WDATimeline() []protocol.DiagnosticMoment
		}
		if errors.As(err, &trail) {
			for _, m := range trail.WDATimeline() {
				if m.At >= 0 && (slices.Contains(wdaSignals, m.Signal) || slices.Contains(wdaRouteSignals, m.Signal)) {
					d.Timeline = append(d.Timeline, m)
				}
				if len(d.Timeline) == 32 {
					break
				}
			}
		}
		var native interface{ WDANativeErrors() []string }
		if errors.As(err, &native) {
			for _, s := range native.WDANativeErrors() {
				if nativeErrorPattern.MatchString(s) && !slices.Contains(d.NativeErrors, s) {
					d.NativeErrors = append(d.NativeErrors, s)
					if len(d.NativeErrors) == 4 {
						break
					}
				}
			}
		}
	case platform == protocol.Android && errors.As(err, &android):
		d.Code = android.AndroidDiagnosticCode()
		switch d.Code {
		case "command-failed":
			d.Component, message = "adb", "ADB 设备命令失败。"
		case "session-lost":
			d.Component, message = "uiautomator2", "UiAutomator2 辅助会话中断。"
		case "helper-occupied":
			d.Component, message = "uiautomator2", android.Error()
		default:
			return nil, ""
		}
	case errors.Is(err, ErrDeviceDisconnected):
		d.Code, message = "device-disconnected", "设备连接中断。"
	case errors.Is(err, ErrSessionLost):
		d.Code, message = "session-lost", "自动化会话中断。"
	case errors.Is(err, ErrUIUnavailable):
		d.Code, message = "ui-unavailable", "设备控件树暂时不可读取。"
	case errors.Is(err, ErrUnlockRequired):
		return nil, ""
	case stage == "open" || stage == "reopen":
		d.Code, message = "session-open-failed", "Runner 未能建立自动化会话。"
	case stage == "prepare":
		d.Code, message = "session-prepare-failed", "自动化会话准备未完成。"
	case stage == "close":
		d.Code, message = "session-close-failed", "Runner 未能确认自动化会话已关闭。"
	default:
		return nil, ""
	}
	return d, message
}

// message is an existing fixed warning which must be retained even if the diagnostic is deduplicated.
func (e Executor) failureWarning(j *Journal, step, stage string, cause error, message string) error {
	d, label := classifyFailure(j.Assignment.Job.Platform, stage, cause)
	if d != nil {
		count := 0
		distinguishReason := wdaRecoveryReason(cause) != ""
		for _, ev := range j.Events {
			prior := ev.Diagnostic
			if prior == nil {
				continue
			}
			count++
			if count >= maxCaseDiagnostics || (step == ev.StepID && prior.Stage == d.Stage && prior.Component == d.Component && prior.Code == d.Code && (!distinguishReason || ev.Message == label) && prior.EvidenceID == d.EvidenceID && slices.Equal(prior.Signals, d.Signals) && slices.Equal(prior.NativeErrors, d.NativeErrors)) {
				d = nil
				break
			}
		}
	}
	optional := message == ""
	if optional {
		if d == nil {
			return nil
		}
		message = label
	}
	if d != nil {
		d.ObservedAt = time.Now().UnixMilli()
	}
	previous := len(j.Events)
	err := e.appendEvent(j, protocol.Event{Kind: "warning", StepID: step, Message: message, Diagnostic: d}, false)
	if err != nil && optional {
		// A diagnostic-only write failure must not change the case verdict or checkpoint.
		j.Events = j.Events[:previous]
		return nil
	}
	return err
}

// In-flight cases can spend many minutes waiting for a person. Retry the prefix through
// the newest diagnostic in sequence, using the existing successful cloud heartbeat.
func reportableEvents(j Journal, cursor int) []protocol.Event {
	pending := j.Events[cursor:]
	if j.Result != nil {
		return pending
	}
	for i := len(pending) - 1; i >= 0; i-- {
		if pending[i].Diagnostic != nil {
			return pending[:i+1]
		}
	}
	return nil
}
