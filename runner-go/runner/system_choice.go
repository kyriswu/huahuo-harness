package runner

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type permissionSession interface {
	PermissionDialog(context.Context, string, string) (string, []string, error)
	ChoosePermission(context.Context, string, string, string, string) error
	PermissionScreenshot(context.Context, string, string) ([]byte, error)
}
type pickerSession interface {
	PickerItems(context.Context, string, string, string) (bool, int, error)
	ChoosePickerItem(context.Context, string, string, string) error
}

var errPermissionNotObserved = errors.New("用例要求验证系统权限弹窗。本次未核实该弹窗，设备可能已经处理过该权限。")
var errChoiceSent = errors.New("system choice dispatched")

var cameraPromptWording = strings.NewReplacer("take pictures and record video", "camera", "take photos and record video", "camera", "拍照和录制视频", "相机", "拍摄照片和录制视频", "相机")

var permissionKinds = map[string]*regexp.Regexp{
	"camera":     regexp.MustCompile(`(?i)\bcamera\b|拍摄|相机|摄像头|相機`),
	"microphone": regexp.MustCompile(`(?i)\bmicrophone\b|record audio|麦克风|麥克風|录音|錄音|录制音频|錄製音訊`),
	"location":   regexp.MustCompile(`(?i)\blocation\b|定位|位置`),
	"photos":     regexp.MustCompile(`(?i)\bphotos?\b|photo library|相册|相簿|图库|照片和视频|(?:访问|存取)(?:您的|你的)?照片`),
}

func permissionTextMatches(text, kind string) (match, conflict bool) {
	// Android's camera prompt describes taking photos; that wording by itself
	// does not request access to the photo library.
	text = cameraPromptWording.Replace(strings.ToLower(text))
	for k, pattern := range permissionKinds {
		if pattern.MatchString(text) {
			if k == kind {
				match = true
			} else {
				conflict = true
			}
		}
	}
	return
}

var unsafePermissionButton = regexp.MustCompile(`(?i)always|all the time|background|permanent|full access|all (?:photos|files|media)|limited access|select(?:ed)? (?:photos|files)|never ask|ask again|始终|一律|总是|總是|永久|后台|背景|所有|全部|完整|部分照片|不再询问|toujours|siempre`)

func permissionButtonScope(label string) string {
	switch strings.ToLower(strings.TrimSpace(strings.ReplaceAll(label, "’", "'"))) {
	case "allow", "ok", "允许", "允許", "好":
		return "allow"
	case "only this time", "allow once", "just this once", "仅此一次", "只有这一次", "仅限这一次", "仅本次允许", "本次使用允许", "允许一次", "允許一次":
		return "allowOnce"
	case "while using the app", "allow while using app", "allow while using the app", "while using this app", "使用应用时允许", "仅在使用中允许", "使用时允许", "使用期间允许", "使用app时允许", "使用 app 时允许", "使用 app 期間允許":
		return "whileUsing"
	case "don't allow", "do not allow", "deny", "拒绝", "不允许", "不允許":
		return "deny"
	}
	return ""
}

func localPermissionButton(buttons []string, choice string) string {
	choices := []string{choice}
	if choice == "allow" {
		choices = []string{"allowOnce", "whileUsing", "allow"}
	}
	for _, want := range choices {
		var found string
		for _, label := range buttons {
			if permissionButtonScope(label) == want {
				if found != "" {
					return ""
				}
				found = label
			}
		}
		if found != "" {
			return found
		}
	}
	return ""
}

func (e Executor) observePermission(ctx context.Context, session Session, j *Journal, step protocol.Step) (bool, error) {
	driver, ok := session.(permissionSession)
	if !ok {
		return false, &HumanChallenge{Kind: "permission"}
	}
	app, policy := j.Assignment.Job.AppID, step.Permission
	text, buttons, err := driver.PermissionDialog(ctx, app, policy.Accuracy)
	if err != nil || text == "" {
		return false, err
	}
	human := &HumanChallenge{Kind: "permission"}
	if permissionKinds[policy.Kind] == nil || !slices.Contains([]string{"allow", "allowOnce", "whileUsing", "deny"}, policy.Choice) {
		return true, human
	}
	match, conflict := permissionTextMatches(text, policy.Kind)
	if conflict {
		return true, human
	}
	if j.SystemChoice == "sent" || j.SystemChoice == "acknowledged" || j.HandoffChallenge != "" {
		return true, nil
	}

	if j.SystemChoiceReadOnly {
		if match && j.SystemChoice == "" {
			j.SystemChoice = "observed"
			if err := e.Store.Save(j); err != nil {
				return true, err
			}
		}
		return true, human
	}
	label := ""
	if match {
		label = localPermissionButton(buttons, policy.Choice)
	}
	if label == "" && len(buttons) > 0 && e.PermissionVision != nil {
		frame, er := driver.PermissionScreenshot(ctx, app, text)
		if er != nil && (errors.Is(er, ErrSessionLost) || errors.Is(er, ErrDeviceDisconnected) || ctx.Err() != nil) {
			return true, er
		}
		if er == nil && len(frame) > 0 {
			suggested, er := e.PermissionVision(ctx, protocol.PermissionVisionRequest{StepID: step.ID, DeviceID: j.Assignment.HardwareHash, CapturedAt: time.Now().UnixMilli(), ScreenScope: "system-permission", Buttons: buttons, Screenshot: frame})
			if er == nil && !unsafePermissionButton.MatchString(suggested) && buttonOccursOnce(&Alert{Buttons: buttons}, suggested) {
				scope := permissionButtonScope(suggested)
				if scope == "" || scope == policy.Choice || policy.Choice == "allow" && (scope == "allowOnce" || scope == "whileUsing") {
					label = suggested
					match = true
				}
			}
		}
	}
	if match && j.SystemChoice == "" {
		j.SystemChoice = "observed"
		if err := e.Store.Save(j); err != nil {
			return true, err
		}
	}
	if label == "" {
		return true, human
	}
	// Save intent before device I/O; a lost reply must never repeat this choice.
	j.SystemChoice = "sent"
	if err := e.append(j, "recovery", step.ID, "已核对系统权限请求，即将按用例选择「"+shortText(label, 60)+"」。", false); err != nil {
		return true, err
	}
	if err := driver.ChoosePermission(ctx, app, text, label, policy.Accuracy); err != nil {
		if ctx.Err() != nil || errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
			return true, err
		}
		return true, human
	}
	j.SystemChoice = "acknowledged"
	if err := e.Store.Save(j); err != nil {
		return true, err
	}
	return true, errChoiceSent
}

func (e Executor) observePicker(ctx context.Context, session Session, j *Journal, step protocol.Step) (bool, error) {
	driver, ok := session.(pickerSession)
	human := &HumanChallenge{Kind: "picker"}
	if !ok {
		return false, human
	}
	picker, app := step.Picker, j.Assignment.Job.AppID
	visible, matches, err := driver.PickerItems(ctx, app, picker.Kind, picker.Label)
	if !visible || err != nil {
		return visible, err
	}
	j.PickerRecovery.Seen = true
	if j.SystemChoice == "sent" || j.HandoffChallenge != "" {
		return true, nil
	}
	if j.SystemChoiceReadOnly || picker.Label == "" || matches != 1 || (picker.Kind != "file" && picker.Kind != "photo") {
		return true, human
	}
	j.SystemChoice = "sent"
	if err := e.append(j, "recovery", step.ID, "已在系统选择器中核对唯一匹配项，即将选择「"+shortText(picker.Label, 100)+"」。", false); err != nil {
		return true, err
	}
	if err := driver.ChoosePickerItem(ctx, app, picker.Kind, picker.Label); err != nil {
		if ctx.Err() != nil || errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
			return true, err
		}
		return true, human
	}
	return true, errChoiceSent
}

func (e Executor) verifyReceipt(ctx context.Context, session Session, j *Journal, step protocol.Step, unique bool, times *verificationTimes) error {
	if step.Permission == nil && step.Picker == nil {
		return e.verifyTapReceipt(ctx, session, j, step, unique, times)
	}
	if step.After == nil || step.Action != "tap" || (step.Permission != nil && step.Picker != nil) || j.PendingStep != step.ID {
		return errAmbiguousTap
	}
	// The picker/alert can arrive after the first foreground read. Poll both it
	// and the original business proof, then start a fresh window after dispatch.
	for {
		probe, cancel := context.WithTimeout(ctx, time.Duration(step.TimeoutMs)*time.Millisecond)
		var visibleSince time.Time
		observedMissingResult := false
		opposite := false
		unverifiedChoice := false
		_, err := pollProof(probe, func() (*Element, error) {
			start := time.Now()
			var visible bool
			var err error
			kind := "permission"
			if step.Picker != nil {
				kind = "picker"
				visible, err = e.observePicker(probe, session, j, step)
			} else {
				visible, err = e.observePermission(probe, session, j, step)
			}
			times.add("系统界面读取", start, err)
			if err != nil {
				return nil, err
			}
			if visible {
				if visibleSince.IsZero() {
					visibleSince = time.Now()
				}
				if time.Since(visibleSince) > time.Second*2 {
					return nil, &HumanChallenge{Kind: kind}
				}
				return nil, nil
			}
			visibleSince = time.Time{}
			if err := e.tapOverlay(probe, session, j, protocol.Step{ID: step.ID}); err != nil {
				if errors.Is(err, ErrAppNotForeground) {
					return nil, &HumanChallenge{Kind: kind}
				}
				return nil, err
			}
			start = time.Now()
			var result *Element
			if step.Permission == nil {
				result, err = readProof(probe, session, j.Assignment.Job.AppID, *step.After, tapExpectedText(j, step), true)
			} else {
				var contrary bool
				result, contrary, err = readPermissionOutcome(probe, session, j, step)
				opposite = opposite || contrary
			}
			if result == nil && err == nil {
				observedMissingResult = true
			}
			times.add("点击结果读取", start, err)
			if errors.Is(err, ErrAppNotForeground) {
				return nil, &HumanChallenge{Kind: kind}
			}
			if result != nil {
				// A system sheet may have appeared over an accessibility element during the read.
				if step.Picker != nil {
					p := session.(pickerSession)
					shown, _, checkErr := p.PickerItems(probe, j.Assignment.Job.AppID, step.Picker.Kind, step.Picker.Label)
					if checkErr != nil || shown {
						return nil, checkErr
					}
				}
				if err := e.tapOverlay(probe, session, j, protocol.Step{ID: step.ID}); err != nil {
					return nil, err
				}
			}
			if result != nil && step.Permission != nil {
				if step.Permission.RequirePrompt && j.SystemChoice == "" {
					return nil, errPermissionNotObserved
				}
				if onlyPermissionCompletion(step, result) || (opposite || permissionOutcomeRequired(j, step, result)) && !permissionOutcomeProved(step, result) {
					// Apps can publish a generic completion before the actual
					// permission status. Use the rest of the original window.
					unverifiedChoice = true
					return nil, nil
				}
			}
			return result, err
		})
		cancel()
		probeExpired := errors.Is(probe.Err(), context.DeadlineExceeded)
		if step.Picker != nil && j.HandoffChallenge == "" && j.SystemChoice == "" && ctx.Err() == nil &&
			(errors.Is(err, errMissing) || observedMissingResult && probeExpired && errors.Is(err, context.DeadlineExceeded)) {
			// An embedded system picker can leave the host in front without exposing
			// its remote items. Keep the checkpoint and let the person choose.
			return &HumanChallenge{Kind: "picker"}
		}
		if step.Permission != nil && step.Permission.RequirePrompt && j.SystemChoice == "" && errors.Is(err, errMissing) {
			return errPermissionNotObserved
		}
		if opposite && step.Permission != nil && (errors.Is(err, errMissing) || probeExpired && errors.Is(err, context.DeadlineExceeded)) {
			if !step.Permission.RequirePrompt && j.HandoffChallenge == "" && j.SystemChoice != "acknowledged" {
				return &HumanChallenge{Kind: "permission"}
			}
			return errPermissionChoiceUnverified
		}
		// A device may remember its decision and never present another prompt.
		// Only ask about Settings after a readable app returned no expected result.
		if step.Permission != nil && !step.Permission.RequirePrompt && j.SystemChoice == "" && j.HandoffChallenge == "" &&
			!unverifiedChoice && observedMissingResult && errors.Is(err, errMissing) && ctx.Err() == nil {
			return &HumanChallenge{Kind: "permission"}
		}
		if unverifiedChoice && ctx.Err() == nil && (errors.Is(err, errMissing) || probeExpired && errors.Is(err, context.DeadlineExceeded)) {
			return errPermissionChoiceUnverified
		}
		if errors.Is(err, errChoiceSent) {
			continue
		}
		return err
	}
}
