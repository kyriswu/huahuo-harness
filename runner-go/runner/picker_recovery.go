package runner

import (
	"context"
	"errors"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type pickerRecovery struct {
	ClearBeforeTap bool   `json:"clearBeforeTap,omitempty"`
	Opener         string `json:"opener,omitempty"`
	Seen           bool   `json:"seen,omitempty"`
	ReopenTried    bool   `json:"reopenTried,omitempty"`
	Notice         string `json:"notice,omitempty"`
}

type pickerStatusReader interface {
	PickerReturnStatus(context.Context) (string, error)
}

// These messages are also interpreted by the Admin when updating the original request.
const (
	pickerCancelled    = "应用已提示选择已取消，请重新打开选择器，完成原来的选择。"
	pickerMismatch     = "应用提示所选项目不符合要求，请重新打开选择器，按原用例重新选择。"
	pickerVisibleAgain = "已重新看到系统选择器，继续等待原来要求的项目。"
)

func pickerBaseline(ctx context.Context, session Session, label, kind string) pickerRecovery {
	reader, ok := session.(pickerStatusReader)
	if !ok {
		return pickerRecovery{}
	}
	check, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	signal, err := reader.PickerReturnStatus(check)
	state := pickerRecovery{ClearBeforeTap: err == nil && signal == "clear"}
	label = strings.ToLower(strings.TrimSpace(label))
	switch kind {
	case "file":
		switch label {
		case "选择文件", "选取文件", "打开文件选择器", "choose file", "select file", "open file picker":
			state.Opener = label
		}
	case "photo":
		switch label {
		case "选择照片", "选取照片", "打开照片选择器", "choose photo", "select photo", "open photo picker":
			state.Opener = label
		}
	}
	return state
}

func (e Executor) recoverPicker(ctx context.Context, session Session, j *Journal, step protocol.Step, visible, recheck bool, waiting func() (bool, error)) error {
	state := &j.PickerRecovery
	if visible {
		if !state.Seen {
			state.Seen = true
			if err := e.Store.Save(j); err != nil {
				return err
			}
		}
		if state.Notice == "" {
			return nil
		}
		state.Notice = ""
		return e.append(j, "recovery", step.ID, pickerVisibleAgain, false)
	}
	reader, ok := session.(pickerStatusReader)
	// The caller still checks for a reopened picker and for the import receipt
	// on each observation. An explicit recheck also refreshes the optional notice.
	if !ok || !state.ClearBeforeTap || (state.Notice != "" && !recheck) {
		return nil
	}
	signal, err := reader.PickerReturnStatus(ctx)
	if err != nil {
		if errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) || ctx.Err() != nil {
			return err
		}
		return nil // An optional hint must not prevent observation of the import receipt.
	}
	if signal == state.Notice || (signal != "cancelled" && signal != "mismatch") {
		return nil
	}
	if verifyForeground(ctx, session, j.Assignment.Job.AppID) != nil {
		return nil
	}
	state.Notice = signal
	message := pickerCancelled
	if signal == "mismatch" {
		message = pickerMismatch
	}
	if err := e.append(j, "recovery", step.ID, message, false); err != nil {
		return err
	}
	if signal != "cancelled" || j.Assignment.Job.Recovery.MaxAttempts == 0 || !state.Seen || state.Opener == "" || state.ReopenTried || j.SystemChoiceReadOnly || j.SystemChoice == "sent" {
		return nil
	}
	current, err := waiting()
	if !current || err != nil {
		return err
	}
	// Re-check the result, picker and the scoped original control after the round trip.
	// In particular, a delayed import receipt takes precedence over a cancellation notice.
	check, cancel := context.WithTimeout(ctx, time.Duration(step.TimeoutMs)*time.Millisecond)
	defer cancel()
	app := j.Assignment.Job.AppID
	if shown, _, err := session.(pickerSession).PickerItems(check, app, step.Picker.Kind, step.Picker.Label); err != nil || shown {
		return nil
	}
	if clean, err := clearMarkerScreen(check, session, app); err != nil || !clean {
		return nil
	}
	if proof, err := readProof(check, session, app, *step.After, tapExpectedText(j, step), true); err != nil || proof != nil {
		return nil
	}
	if signal, err := reader.PickerReturnStatus(check); err != nil || signal != "cancelled" {
		return nil
	}
	entry, err := readProof(check, session, app, step.Target, nil, true)
	if err != nil || entry == nil || strings.ToLower(strings.TrimSpace(entry.Text)) != state.Opener {
		return nil
	}
	state.ReopenTried = true
	if err := e.Store.Save(j); err != nil {
		return err
	}
	err = session.Tap(check, entry.Ref)
	if errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) {
		return err
	}
	// If the tap response is uncertain, observe the same picker instead of repeating the tap.
	return e.append(j, "recovery", step.ID, "已尝试重新打开选择器，继续核对原步骤。", false)
}
