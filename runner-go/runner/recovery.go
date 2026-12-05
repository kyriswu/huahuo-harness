package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type Alert struct {
	Kind    string // Driver-attested system prompt when available.
	Text    string
	Buttons []string
	// Signed locator evidence inside this modal. Never used to perform input.
	ContainsTarget func(context.Context, protocol.Locator, *string) (bool, error)
}

type alertSession interface {
	CurrentAlert(context.Context) (*Alert, error)
	PressAlertButton(context.Context, string, string) error
}

type systemPromptSession interface {
	OwnsSystemPrompt(context.Context) (bool, error)
}

type reactivatingSession interface {
	Reactivate(context.Context) (*AppReactivation, error)
}

// Android supplies observations from the original case session and this
// recovery. Zero means unobserved, never proof that a process exited.
type AppReactivation struct {
	PreviousPID, BeforePID, AfterPID int
	LaunchState, ExitReason          string
}

const androidProcessExitWarning = "Android 应用进程已退出"
const androidCrashEvidence = "Android 系统确认应用崩溃"

func (a AppReactivation) event(stepID string) protocol.Event {
	event := protocol.Event{Kind: "warning", StepID: stepID}
	previous := a.PreviousPID
	if previous == 0 {
		previous = a.BeforePID
	}
	switch {
	case previous != 0 && a.AfterPID != 0 && previous != a.AfterPID:
		reason := a.ExitReason
		if reason == "" {
			reason = "退出原因未确认"
		}
		event.AppProcess = "restarted"
		if reason == androidCrashEvidence {
			event.AppProcess = "crashed"
		}
		event.Message = fmt.Sprintf("%s，应用已重新启动（PID %d → %d）。%s。", androidProcessExitWarning, previous, a.AfterPID, reason)
	case previous != 0 && previous == a.BeforePID && previous == a.AfterPID && a.LaunchState != "COLD":
		event.Kind, event.AppProcess = "recovery", "same"
		event.Message = fmt.Sprintf("Android 应用切后台，恢复前后为同一进程（PID %d）。", previous)
	default:
		detail := ""
		if a.LaunchState == "COLD" {
			detail = "，系统报告本次为冷启动"
		}
		event.AppProcess = "unknown"
		event.Message = "Android 应用进程状态未知" + detail + "。缺少能区分切后台与进程退出的证据。"
	}
	return event
}

type AssessVision func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error)

var errSeenRecoveryScene = errors.New("this step already received a decision for the current scene")
var errVisualUnavailable = errors.New("截图或云端视觉判断暂不可用，原步骤尚未核实")
var errInterrupted = errors.New("an unexpected dialog obscured the current step")
var errNewOverlay = errors.New("another dialog appeared before the proposed action")

type stepRecovery struct {
	executor    Executor
	journal     *Journal
	step        protocol.Step
	session     Session
	observation []byte            // Only kept in memory until the proposed navigation has been verified.
	liveLabels  map[string]string // Offered choice to on-device tab caption, for this frame only.
}

func (r stepRecovery) policy() protocol.Recovery { return r.journal.Assignment.Job.Recovery }

var standardNavigation = []string{"去登录", "手机号登录", "验证码登录", "返回"}
var navigationPageName = regexp.MustCompile(`(?i)^(?:[\p{Han}]{0,14}(?:列表|详情|中心|页面|设置|首页|帮助|记录|历史|分类|概览)|(?:[a-z]+ ){0,3}(?:list|details|center|page|settings|home|help|history|overview))$`)

func (r stepRecovery) navigationLabels() []string {
	labels := slices.Clone(standardNavigation)
	custom := r.policy().NavigationLabels
	if len(custom) > 8 {
		return labels
	}
	for _, label := range custom {
		if len([]rune(label)) <= 32 && navigationPageName.MatchString(label) &&
			!protocol.ProtectedNavigationAction(label) && !slices.Contains(labels, label) {
			labels = append(labels, label)
		}
	}
	return labels
}

type liveNavigationReader interface {
	LiveNavigationTabs(context.Context) (map[string]protocol.Locator, error)
}

// By default only the opening checkpoint may acquire a route. Later
// checkpoints need individual authorization so postconditions cannot be
// satisfied by navigating away from the result of the preceding action.
func (r stepRecovery) liveNavigationEnabled() bool {
	j := r.journal
	policy := r.policy()
	if !policy.DiscoverNavigation || j.Checkpoint < 0 || j.Checkpoint >= len(j.Assignment.Job.Steps) {
		return false
	}
	assigned := j.Assignment.Job.Steps[j.Checkpoint]
	if !assigned.ReadOnlyNavigationCheckpoint() || assigned.ID != r.step.ID || assigned.Action != r.step.Action || assigned.Target != r.step.Target {
		return false
	}
	if policy.NavigationStepIDs == nil {
		return j.Checkpoint == 0
	}
	return slices.Contains(policy.NavigationStepIDs, assigned.ID)
}

// A locator may match the destination's unselected tab as well as page
// content. Native drivers remove only elements attested as that tab.
type destinationReader interface {
	ReadNavigationDestination(context.Context, protocol.Locator) ([]Element, error)
}

type destinationSession struct {
	Session
	reader destinationReader
}

func (s destinationSession) Find(ctx context.Context, target protocol.Locator) ([]Element, error) {
	elements, err := s.reader.ReadNavigationDestination(ctx, target)
	if errors.Is(err, ErrSeparateObservation) {
		return s.Session.Find(ctx, target)
	}
	return elements, err
}

// Keep semantic label matching confined to observations. A tap or text input
// must still resolve its original control.
type proofTargetReader interface {
	ReadProofTarget(context.Context, protocol.Locator) ([]Element, error)
}

type proofTargetSession struct {
	Session
	read func(context.Context, protocol.Locator) ([]Element, error)
}

func (s proofTargetSession) Find(ctx context.Context, l protocol.Locator) ([]Element, error) {
	return s.read(ctx, l)
}

func proofSession(s Session) Session {
	if reader, ok := s.(proofTargetReader); ok {
		return proofTargetSession{s, reader.ReadProofTarget}
	}
	return s
}

func (r stepRecovery) goalSession() Session {
	// Only a verified tap may resolve a title split from its subtitle. Its
	// after-condition still goes through the original locator and receipt.
	if r.step.Action == "tap" && r.step.After != nil && r.step.Permission == nil && r.step.Picker == nil && r.step.ExternalCompletion == nil {
		if reader, ok := r.session.(interface {
			ReadTapTarget(context.Context, protocol.Locator) ([]Element, error)
		}); ok {
			return proofTargetSession{r.session, reader.ReadTapTarget}
		}
	}
	if reader, ok := r.session.(destinationReader); ok && r.liveNavigationEnabled() {
		return destinationSession{r.session, reader}
	}
	// Only a directly assigned visibility assertion may use alternate native
	// evidence. Keep action receipts and navigation destinations on their
	// original, stricter readers.
	if r.step.Action == "assertVisible" && r.journal.Checkpoint >= 0 && r.journal.Checkpoint < len(r.journal.Assignment.Job.Steps) {
		assigned := r.journal.Assignment.Job.Steps[r.journal.Checkpoint]
		if assigned.ID == r.step.ID && assigned.Action == r.step.Action && assigned.Target == r.step.Target {
			if reader, ok := r.session.(interface {
				ReadVisibleTarget(context.Context, protocol.Locator) ([]Element, error)
			}); ok {
				return proofTargetSession{r.session, reader.ReadVisibleTarget}
			}
		}
	}
	if r.step.ReadOnlyNavigationCheckpoint() {
		return proofSession(r.session)
	}
	return r.session
}

func (r stepRecovery) currentTabs(ctx context.Context) (map[string]protocol.Locator, error) {
	reader, ok := r.session.(liveNavigationReader)
	if !ok || !r.liveNavigationEnabled() {
		return nil, nil
	}
	if err := r.navigationScope(ctx); err != nil {
		return nil, err
	}
	tabs, err := reader.LiveNavigationTabs(ctx)
	if err != nil {
		return nil, err
	}
	return tabs, r.navigationScope(ctx)
}

func (r stepRecovery) useAttempt(message string) error {
	if r.journal.RecoveryAttempts >= r.policy().MaxAttempts {
		return errInterrupted
	}
	r.journal.RecoveryAttempts++
	return r.executor.append(r.journal, "recovery", r.step.ID, message, false)
}

var legacyPairingStep = regexp.MustCompile(`(?i)配对|配對|蓝牙|藍牙|(?:硬件|设备).{0,8}(?:连接|绑定)|(?:连接|绑定).{0,8}(?:硬件|设备)|bluetooth|(?:^|[^a-z])pair(?:ed|ing)?(?:$|[^a-z])`)

var legacyPairingProhibition = regexp.MustCompile(`(?i)(?:禁止|不得|请勿|不要|不能|不可|无需)\s*(?:短按|按)[^。，；]{0,18}配对键|(?:do not|must not|never) press\b[^.,;]{0,30}\bpairing (?:button|key)\b`)
var legacyReviewReason = regexp.MustCompile(`^(?:当前|目前|现有|现场)?(?:证据(?:不足|不够)|(?:没有|无)可(?:现场)?执行的?(?:现场)?(?:操作|动作))`)

// Older visual reports have only a reason. Only the original, affirmative
// one-button cue may request a handoff; the cloud still authorizes the open.
func (r stepRecovery) legacyReportDisposition(reason string) string {
	reason = strings.TrimSuffix(strings.TrimSpace(reason), "。")
	if reason != "请测试员按一下硬件配对键" {
		if legacyReviewReason.MatchString(reason) {
			return "needs-review"
		}
		return ""
	}
	step := r.step
	if step.Action != "assertText" && step.Action != "assertVisible" && step.Action != "wait" {
		return "needs-review"
	}
	goal := []string{step.ID, step.Target.Value}
	if step.ExpectedText != nil {
		goal = append(goal, *step.ExpectedText)
	}
	if business := r.journal.Assignment.Job.BusinessContext; business != nil {
		if legacyPairingProhibition.MatchString(business.Goal) || legacyPairingProhibition.MatchString(business.PassCondition) ||
			slices.ContainsFunc(business.Rules, func(rule protocol.BusinessRule) bool { return legacyPairingProhibition.MatchString(rule.Text) }) {
			return "needs-review"
		}
		goal = append(goal, business.Goal, business.PassCondition)
	}
	if slices.ContainsFunc(goal, legacyPairingStep.MatchString) {
		return "pairing-button"
	}
	return "needs-review"
}

func (r *stepRecovery) assess(ctx context.Context, kind string, alert *Alert) (protocol.VisionAssessment, error) {
	var empty protocol.VisionAssessment
	state := &r.journal.VisualRecovery
	used := state.Round
	if state.AwaitingDecision {
		used-- // No decision from the reserved round has reached a device action.
	} else if r.journal.VisionRequested && used == 0 {
		used = 1 // Older journals reserved their sole vision request before sending it.
	}
	limit := min(3, r.policy().MaxAttempts)
	if r.executor.Vision == nil || used >= limit || state.Pending || r.journal.PendingStep != "" ||
		r.journal.RecoveryAttempts >= limit || ctx.Err() != nil {
		return empty, nil
	}
	app := r.journal.Assignment.Job.AppID
	scope := func(read context.Context) error {
		if alert == nil {
			if kind == "missing-target" && r.liveNavigationEnabled() {
				return r.navigationScope(read)
			}
			return verifyForeground(read, r.session, app)
		}
		if err := r.alertScope(read); err != nil {
			return err
		}
		current, err := r.session.(alertSession).CurrentAlert(read)
		if err != nil {
			return err
		}
		if current == nil || current.Kind != alert.Kind || current.Text != alert.Text || !slices.Equal(current.Buttons, alert.Buttons) {
			return errInterrupted
		}
		return nil
	}
	request := protocol.VisionRequest{StepID: r.step.ID, Kind: kind, Round: used + 1, Resume: state.AwaitingDecision,
		RetainScreenshot: r.executor.Screenshots}
	if request.Resume {
		request.PreviousOutcome = state.RequestOutcome
	} else if used > 0 {
		request.PreviousOutcome = state.Outcome
		if request.PreviousOutcome == "" {
			request.PreviousOutcome = "action-unavailable"
		}
	}
	if alert != nil {
		request.AlertText = shortText(alert.Text, 1200)
		for _, label := range alert.Buttons {
			if len([]rune(label)) <= 150 && len(request.Buttons) < 20 {
				request.Buttons = append(request.Buttons, label)
			}
		}
	} else {
		request.NavigationLabels = r.navigationLabels()
	}
	r.liveLabels = nil
	if kind == "missing-target" && alert == nil && r.liveNavigationEnabled() {
		probe, stop := context.WithTimeout(ctx, 12*time.Second)
		tabs, readErr := r.currentTabs(probe)
		stop()
		if ctx.Err() != nil {
			return empty, ctx.Err()
		}
		if errors.Is(readErr, errNewOverlay) || errors.Is(readErr, ErrAppNotForeground) || errors.Is(readErr, ErrSessionLost) || errors.Is(readErr, ErrDeviceDisconnected) {
			return empty, readErr
		}
		if readErr == nil {
			r.liveLabels = make(map[string]string)
			named, indexed := len(request.NavigationLabels), 0
			for _, label := range slices.Sorted(maps.Keys(tabs)) {
				if !protocol.LiveNavigationTabLabel(label) {
					continue
				}
				choice := protocol.LiveTabChoice(r.journal.Assignment.Job.RunID, r.step.ID, label)
				if slices.Contains(request.NavigationLabels, label) {
					choice = label // An authored route still requires its observed role.
				}
				if !slices.Contains(request.NavigationLabels, choice) {
					if choice == label && named < 12 {
						named++
					} else {
						if indexed == 8 {
							continue
						}
						choice = protocol.LiveTabKey(r.journal.Assignment.Job.RunID, r.step.ID, label)
						indexed++
					}
					request.NavigationLabels = append(request.NavigationLabels, choice)
				}
				r.liveLabels[choice] = label
			}
		}
	}
	// Same pixels may describe a different obstruction. Bind the local memory to
	// the signed step and verified dialog. A transient read error is not a new screen.
	var alertKind, alertText string
	var alertButtons []string
	if alert != nil {
		alertKind, alertText, alertButtons = alert.Kind, alert.Text, alert.Buttons
	}
	contextKey, err := json.Marshal([]any{r.journal.Assignment.Job.RunID, r.step.ID, kind, alertKind, alertText, alertButtons, request.NavigationLabels})
	if err != nil {
		return empty, err
	}
	readScene := func() (recoveryScene, error) {
		// Capture includes foreground and device identity checks on both sides.
		snapshot, done := context.WithTimeout(ctx, 15*time.Second)
		defer done()
		screenshot, err := captureScoped(snapshot, r.session, scope)
		if err != nil && snapshot.Err() == nil && !errors.Is(err, errInterrupted) && !errors.Is(err, errNewOverlay) && !errors.Is(err, ErrAppNotForeground) &&
			!errors.Is(err, ErrSessionLost) && !errors.Is(err, ErrDeviceDisconnected) {
			screenshot, err = captureScoped(snapshot, r.session, scope)
		}
		if err != nil {
			if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) ||
				errors.Is(err, ErrAppNotForeground) || errors.Is(err, errInterrupted) || errors.Is(err, errNewOverlay) || ctx.Err() != nil {
				return recoveryScene{}, err
			}
			return recoveryScene{}, errVisualUnavailable
		}
		scene, err := newRecoveryScene(screenshot, string(contextKey))
		if err != nil {
			return recoveryScene{}, errVisualUnavailable
		}
		request.Screenshot = screenshot
		return scene, nil
	}
	scene, err := readScene()
	if err != nil {
		return empty, err
	}
	// The cloud still owns any unanswered decision. A cached scene is never an action.
	if !state.AwaitingDecision {
		match := matchRecoveryScene(state.Seen, scene, nil)
		if match == confirmLocalChange {
			if err := wait(ctx, 200*time.Millisecond); err != nil {
				return empty, err
			}
			first := scene
			scene, err = readScene()
			if err != nil {
				return empty, err
			}
			match = matchRecoveryScene(state.Seen, scene, &first)
		}
		if match == knownScene {
			state.AppliedRound = 0
			return empty, errSeenRecoveryScene
		}
	}
	state.Round, state.RequestOutcome, state.AwaitingDecision = request.Round, request.PreviousOutcome, true
	state.Outcome, state.AppliedRound = "action-unavailable", 0
	r.journal.VisionRequested = true
	if err := r.executor.append(r.journal, "recovery", r.step.ID, fmt.Sprintf("已保存第 %d 轮观察，正在请求云端判断当前中断。", request.Round), false); err != nil {
		return empty, err
	}
	requestCtx, cancel := context.WithTimeout(ctx, cloud.VisionRecoveryTimeout)
	defer cancel()
	if err := requestCtx.Err(); err != nil {
		return empty, err
	}
	assessment, err := requestVisionDecision(requestCtx, r.executor.Vision, request)
	if err != nil {
		if ctx.Err() != nil {
			return empty, ctx.Err()
		}
		if saveErr := r.executor.append(r.journal, "warning", r.step.ID, "云端视觉判断未返回可用结果，正在按原条件复核。", false); saveErr != nil {
			return empty, saveErr
		}
		return empty, errVisualUnavailable
	}
	if kind == "missing-target" && alert == nil && assessment.Decision == "report" && assessment.Disposition == "" &&
		assessment.ButtonLabel == "" && assessment.TargetText == "" {
		assessment.Disposition = r.legacyReportDisposition(assessment.Reason)
	}
	if assessment.Decision == "navigate" || (assessment.Decision == "report" && assessment.Disposition == "pairing-button") {
		r.observation = request.Screenshot
	}
	reason := shortText(strings.Join(strings.Fields(assessment.Reason), " "), 360)
	if reason != "" {
		if err := r.executor.append(r.journal, "recovery", r.step.ID, "视觉判断："+reason, false); err != nil {
			return empty, err
		}
	}
	// Save this together with the action intent or step outcome. If we crash
	// first, the cloud may replay the decision; the phone has not been touched.
	state.AwaitingDecision = false
	if assessment.RecheckIfUnchanged {
		// New operator evidence supersedes the opinions made before it arrived.
		state.Seen = nil
		state.LocalRechecks = 0
	} else {
		state.Seen = append(state.Seen, scene)
	}
	return assessment, nil
}

// All deliveries share the deadline and observation of one durable round.
func requestVisionDecision(ctx context.Context, send AssessVision, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
	pollDelay := [...]time.Duration{time.Second, 4 * time.Second, 8 * time.Second}
	polls, retriedTransport := 0, false
	for {
		assessment, err := send(ctx, request)
		if err == nil || ctx.Err() != nil {
			return assessment, err
		}
		var status *cloud.StatusError
		delay := 350 * time.Millisecond
		switch {
		case errors.As(err, &status) && status.Status == 425:
			if polls == len(pollDelay) {
				return assessment, err
			}
			delay = pollDelay[polls]
			polls++
		case !retriedTransport && transientIOError(err):
			retriedTransport = true
		default:
			// A 409 means the evidence/lease has changed. Observe the original target.
			return assessment, err
		}
		if err := wait(ctx, delay); err != nil {
			return assessment, err
		}
	}
}

func shortText(value string, max int) string {
	runes := []rune(value)
	if len(runes) > max {
		return string(runes[:max])
	}
	return value
}

func buttonOccursOnce(alert *Alert, label string) bool {
	if alert == nil || label == "" {
		return false
	}
	count := 0
	for _, button := range alert.Buttons {
		if button == label {
			count++
		}
	}
	return count == 1
}

func harmlessDismiss(label string) bool {
	return slices.Contains([]string{"关闭", "取消", "稍后", "稍后再说", "以后再说", "close", "cancel", "not now", "dismiss"}, strings.ToLower(label))
}

type HumanChallenge = protocol.HumanChallenge

func (a Alert) humanChallenge() *HumanChallenge {
	if kind := protocol.HumanPromptKind(a.Kind, a.Text, a.Buttons); kind != "" {
		return &HumanChallenge{Kind: kind}
	}
	return nil
}

func (a Alert) shows(text string) bool {
	text = strings.TrimSpace(text)
	if text == "" {
		return false
	}
	if slices.Contains(a.Buttons, text) || strings.TrimSpace(a.Text) == text {
		return true
	}
	for _, line := range strings.Split(a.Text, "\n") {
		if strings.TrimSpace(line) == text {
			return true
		}
	}
	return false
}

// Only an element selected by the original read-only step, visible in this
// dialog, can satisfy the assertion. A similarly named item behind it cannot.
func (r stepRecovery) readAlertProof(ctx context.Context, ui alertSession, alert *Alert) (*Element, error) {
	if r.step.Action != "wait" && r.step.Action != "assertVisible" && r.step.Action != "assertText" {
		return nil, nil
	}
	// Native permission prompts may be owned by the OS, outside app selectors.
	// In that case preserve the original scope restriction.
	app := r.journal.Assignment.Job.AppID
	proof, err := readProof(ctx, r.session, app, r.step.Target, r.step.ExpectedText, true)
	if errors.Is(err, ErrAppNotForeground) {
		return nil, nil
	}
	if err != nil || proof == nil || !alert.shows(proof.Text) {
		return nil, err
	}
	current, err := ui.CurrentAlert(ctx)
	if err != nil || current == nil || current.Text != alert.Text || !current.shows(proof.Text) {
		return nil, err
	}
	if err := verifyForeground(ctx, r.session, app); err != nil {
		return nil, err
	}
	return proof, nil
}

// Only an optional notice with an explicit one-time deferral is eligible.
// General cancellation, persistent preferences and permission prompts need
// separate evidence. Keep a notice intact if the test covers that topic.
var optionalNotice = regexp.MustCompile(`(?i)新版本|版本更新|更新应用|新功能|评分|给.{1,8}打分|update available|new version|what.s new|new features?|rate (?:this|our|the) app`)
var noticeTestSubject = regexp.MustCompile(`(?i)版本|升级|更新|新功能|引导|评分|打分|评价|弹窗|对话框|version|updat|upgrad|feature|onboarding|rating|rate the app|dialog|pop.?up`)
var consequentialNotice = regexp.MustCompile(`(?i)强制|必须|必須|授权|权限|访问|存取|粘贴|貼上|数据|草稿|保存|覆盖|删除|丢弃|退出|登录|支付|购买|账户|账号|密码|通知|协议|隐私|身份|must|required|mandatory|permission|access|paste|data|draft|save|overwrite|delete|discard|log.?out|sign.?in|pay|purchas|account|password|notification|consent|privacy`)

func (r stepRecovery) optionalDeferral(alert *Alert) string {
	if !optionalNotice.MatchString(alert.Text) || consequentialNotice.MatchString(alert.Text) || alert.humanChallenge() != nil {
		return ""
	}
	job := r.journal.Assignment.Job
	if job.BusinessContext != nil && (noticeTestSubject.MatchString(job.BusinessContext.Goal) || noticeTestSubject.MatchString(job.BusinessContext.PassCondition)) {
		return ""
	}
	if r.journal.Checkpoint >= len(job.Steps) {
		return ""
	}
	step := job.Steps[r.journal.Checkpoint]
	relevant := []string{step.Prompt, step.Target.Value, step.CompletionDescription, step.ManualVerification}
	if step.ExpectedText != nil {
		relevant = append(relevant, *step.ExpectedText)
	}
	if step.After != nil {
		relevant = append(relevant, step.After.Value)
	}
	for _, v := range relevant {
		if noticeTestSubject.MatchString(v) || alert.shows(v) {
			return ""
		}
	}
	var label string
	for _, button := range alert.Buttons {
		if consequentialNotice.MatchString(button) {
			return ""
		}
		switch strings.ToLower(strings.TrimSpace(button)) {
		case "稍后", "稍后再说", "以后再说", "下次再说", "not now", "later", "remind me later":
			if label != "" {
				return ""
			}
			label = button
		}
	}
	return label
}

// Persist the chosen low-risk action before
// dispatch so a lost acknowledgement cannot cause a second click on resume.
func (r stepRecovery) dismissLowRiskOverlay(ctx context.Context, alert *Alert) (bool, error) {
	const intent = "准备点按已核实的低风险弹窗选项，随后重新核对原目标。"
	if alert.Kind == "passive" || r.journal.SystemChoiceReadOnly || r.journal.HandoffChallenge != "" ||
		r.policy().MaxAttempts <= r.journal.RecoveryAttempts ||
		slices.ContainsFunc(r.journal.Events, func(e protocol.Event) bool { return e.StepID == r.step.ID && e.Message == intent }) {
		return false, nil
	}
	label, err := r.configuredAlertButton(alert)
	if err != nil {
		return false, nil
	}
	inferred := label == ""
	if inferred {
		label = r.optionalDeferral(alert)
	}
	if !buttonOccursOnce(alert, label) {
		return false, nil
	}
	var press func() (bool, error)
	if denial := protocol.PasteDenial(alert.Text, alert.Buttons); denial != "" && label == denial {
		// Only decline this one transfer, with the native receiving app verified.
		driver, ok := r.session.(interface {
			DeclinePaste(context.Context, string, string, string) (bool, error)
		})
		if !ok {
			return false, nil
		}
		press = func() (bool, error) {
			return driver.DeclinePaste(ctx, r.journal.Assignment.Job.AppID, alert.Text, label)
		}
	} else {
		device, ok := r.session.(alertSession)
		if !ok || alert.humanChallenge() != nil || (!inferred && !harmlessDismiss(label)) {
			return false, nil
		}
		press = func() (bool, error) { return true, device.PressAlertButton(ctx, label, alert.Text) }
	}
	if r.step.Action == "handoff" {
		if r.executor.Handoff == nil || r.journal.HandoffID == "" {
			return false, nil
		}
		request, now, err := r.executor.Handoff(ctx, r.step.ID, "open")
		if err != nil {
			return false, err
		}
		if request.RequestID != r.journal.HandoffID || request.State != "waiting" || request.ExpiresAt <= now || (request.Reply != nil && request.Reply.Decision != "recheck") {
			return false, nil
		}
	}
	if err := r.alertScope(ctx); err != nil {
		return false, err
	}
	if err := r.useAttempt(intent); err != nil {
		return false, err
	}
	if err := r.alertScope(ctx); err != nil {
		return false, err
	}
	dispatched, err := press()
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) {
		return false, err
	}
	if err != nil || !dispatched {
		return false, nil
	}
	// Only the verified low-risk button caption belongs in the receipt. The
	// prompt can contain a personal device name or another app's content.
	message := "已点按「" + strings.TrimSpace(label) + "」，正在重新核对原目标。"
	return true, r.executor.append(r.journal, "recovery", r.step.ID, message, false)
}

func (r stepRecovery) configuredAlertButton(alert *Alert) (string, error) {
	var configured string
	for _, rule := range r.policy().Alerts {
		if rule.StepID != r.step.ID || rule.TextIncludes == "" || !strings.Contains(alert.Text, rule.TextIncludes) {
			continue
		}
		if configured != "" && configured != rule.ButtonLabel {
			return "", errInterrupted
		}
		configured = rule.ButtonLabel
	}
	return configured, nil
}

func (r stepRecovery) alertButton(ctx context.Context, alert *Alert) (string, error) {
	configured, err := r.configuredAlertButton(alert)
	if err != nil {
		return "", err
	}
	if buttonOccursOnce(alert, configured) && !r.journal.VisualRecovery.AwaitingDecision {
		return configured, nil
	}
	if configured == "" && !r.journal.VisualRecovery.AwaitingDecision && optionalNotice.MatchString(alert.Text) {
		if label := r.optionalDeferral(alert); label != "" {
			return label, nil
		}
		// The case may require the prompt, or the options may have a lasting
		// effect. A model-selected close cannot override that ambiguity.
		return "", errInterrupted
	}
	assessment, err := r.assess(ctx, "unexpected-alert", alert)
	if err != nil {
		return "", err
	}
	if assessment.Decision == "dismiss" && harmlessDismiss(assessment.ButtonLabel) && buttonOccursOnce(alert, assessment.ButtonLabel) {
		r.journal.VisualRecovery.LastAction = "dismiss"
		return assessment.ButtonLabel, nil
	}
	if assessment.Decision == "wait" {
		r.journal.VisualRecovery.LastAction = "wait"
		return "", nil
	}
	return "", errInterrupted
}

func (r stepRecovery) alertScope(ctx context.Context) error {
	err := verifyForeground(ctx, r.session, r.journal.Assignment.Job.AppID)
	ios, isSystemPrompt := r.session.(systemPromptSession)
	if errors.Is(err, ErrAppNotForeground) && isSystemPrompt {
		owned, scopeErr := ios.OwnsSystemPrompt(ctx)
		if scopeErr != nil {
			return scopeErr
		}
		if owned {
			return nil
		}
	}
	return err
}

func (r stepRecovery) clearAlert(ctx context.Context, ui alertSession, alert *Alert) error {
	if r.journal.PendingStep != "" || r.journal.VisualRecovery.Pending || r.journal.RecoveryAttempts >= r.policy().MaxAttempts {
		return errInterrupted
	}
	oldRound := r.journal.VisualRecovery.Round
	var label string
	var err error
	if alert.Kind != "passive" {
		label, err = r.alertButton(ctx, alert)
	}
	// A temporarily unavailable model cannot tell us whether a banner will
	// disappear by itself. Spend the existing recovery budget observing only.
	seen := errors.Is(err, errSeenRecoveryScene)
	if seen || errors.Is(err, errVisualUnavailable) || (r.executor.Vision == nil && errors.Is(err, errInterrupted)) {
		label, err = "", nil
	}
	if err != nil {
		return err
	}
	current, err := ui.CurrentAlert(ctx)
	if err != nil || current == nil {
		return err
	}
	if current.Text != alert.Text {
		return errInterrupted
	}
	if label == "" {
		if r.journal.VisualRecovery.AwaitingDecision {
			// No device action was taken from this observation. Retire the
			// unanswered round before collecting evidence on the next page.
			r.journal.VisualRecovery.AwaitingDecision = false
		} else if !seen && r.journal.VisualRecovery.LastAction == "wait" {
			r.journal.VisualRecovery.AppliedRound = r.journal.VisualRecovery.Round
		}
		r.journal.VisualRecovery.Outcome = "alert-still-present"
		if seen {
			if !r.canRecheckScene() {
				return errInterrupted
			}
			err = r.recheckScene()
		} else {
			err = r.useAttempt("短暂等待弹窗消失后核对原步骤。")
		}
		if err != nil {
			return err
		}
		deadline, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		for wait(deadline, 200*time.Millisecond) == nil {
			current, err := ui.CurrentAlert(deadline)
			if err != nil || current == nil {
				return err
			}
			if current.Text != alert.Text {
				break
			}
		}
		return ctx.Err() // Observe the alert again before considering a further decision.
	}
	if challenge := current.humanChallenge(); challenge != nil {
		return challenge
	}
	if !buttonOccursOnce(current, label) {
		return errInterrupted
	}
	if err := r.alertScope(ctx); err != nil {
		return err
	}
	r.journal.PendingStep, r.journal.PendingAlert = r.step.ID, true
	if err := r.useAttempt("按已核对的按钮处理弹窗，然后检查原目标。"); err != nil {
		return err
	}
	if err := r.alertScope(ctx); err != nil {
		r.journal.PendingStep, r.journal.PendingAlert = "", false
		return errors.Join(err, r.executor.Store.Save(r.journal))
	}
	if err := ui.PressAlertButton(ctx, label, current.Text); err != nil {
		var challenge *HumanChallenge
		if errors.As(err, &challenge) {
			// The driver detected a personal prompt on its final read and
			// explicitly did not dispatch the recorded recovery click.
			r.journal.PendingStep, r.journal.PendingAlert = "", false
			return errors.Join(err, r.executor.Store.Save(r.journal))
		}
		return err
	}
	remaining, err := ui.CurrentAlert(ctx)
	if err != nil {
		return err
	}
	if remaining != nil && remaining.Text == current.Text {
		return errInterrupted
	}
	r.journal.PendingStep, r.journal.PendingAlert = "", false
	if r.journal.VisualRecovery.Round > oldRound {
		r.journal.VisualRecovery.AppliedRound = r.journal.VisualRecovery.Round
		r.journal.VisualRecovery.Outcome = "screen-changed"
	}
	return r.executor.Store.Save(r.journal)
}

func (r stepRecovery) foreground(ctx context.Context) (*Element, error) {
	changes := 0
	if ui, ok := r.session.(alertSession); ok {
		retriedProof := false
		for {
			alert, err := ui.CurrentAlert(ctx)
			// A hierarchy read can start in the app and finish on the launcher.
			// That invalidates the dialog snapshot. Re-read the foreground below.
			if errors.Is(err, ErrAppNotForeground) {
				break
			}
			if err != nil {
				return nil, err
			}
			if alert == nil {
				break
			}
			proof, readErr := r.readAlertProof(ctx, ui, alert)
			if proof != nil {
				return proof, nil
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if errors.Is(readErr, ErrSessionLost) || errors.Is(readErr, ErrDeviceDisconnected) {
				return nil, readErr
			}
			// The dialog may itself be the expected result. Observe it afresh
			// before dismissing it or asking the operator to intervene.
			if !retriedProof && interruptedPageRead(readErr) {
				retriedProof = true
				continue
			}
			if challenge := alert.humanChallenge(); challenge != nil {
				if err := r.alertScope(ctx); err != nil {
					return nil, err
				}
				current, err := ui.CurrentAlert(ctx)
				if err != nil {
					return nil, err
				}
				if current == nil {
					break
				}
				if current.Text != alert.Text || current.Kind != alert.Kind || !slices.Equal(current.Buttons, alert.Buttons) {
					changes++
					if changes > max(1, r.policy().MaxAttempts) {
						return nil, errInterrupted
					}
					continue
				}
				if readErr == nil {
					if acted, actErr := r.dismissLowRiskOverlay(ctx, current); actErr != nil {
						return nil, actErr
					} else if acted {
						continue
					}
				}
				return nil, challenge
			}
			if err := r.clearAlert(ctx, ui, alert); err != nil {
				if r.journal.PendingStep == "" && !r.journal.VisualRecovery.Pending && (errors.Is(err, errInterrupted) || errors.Is(err, errVisualUnavailable)) {
					if scopeErr := r.alertScope(ctx); scopeErr != nil {
						return nil, scopeErr
					}
					now, readErr := ui.CurrentAlert(ctx)
					if readErr != nil {
						return nil, readErr
					}
					if now == nil {
						break
					}
					if now.Text == alert.Text && slices.Equal(now.Buttons, alert.Buttons) {
						if now.Kind == "passive" {
							return nil, ErrUIUnavailable
						}
						return nil, &HumanChallenge{Kind: "unexpected-prompt"}
					}
				}
				return nil, err
			}
		}
	}
	return nil, r.ensureAppForeground(ctx)
}
func (r stepRecovery) ensureAppForeground(ctx context.Context) error {
	app := r.journal.Assignment.Job.AppID
	err := verifyForeground(ctx, r.session, app)
	ui, canReactivate := r.session.(reactivatingSession)
	if !errors.Is(err, ErrAppNotForeground) || !canReactivate || !r.policy().Reactivate || r.journal.PendingStep != "" {
		return err
	}
	if pause := time.Duration(r.policy().BannerWaitMs) * time.Millisecond; pause > 0 {
		if err := wait(ctx, pause); err != nil {
			return err
		}
		err = verifyForeground(ctx, r.session, app)
		if !errors.Is(err, ErrAppNotForeground) {
			return err
		}
	}
	if err := r.useAttempt("目标应用已跳出，正在恢复前台。"); err != nil {
		return err
	}
	observation, err := ui.Reactivate(ctx)
	if observation != nil {
		if saveErr := r.executor.appendEvent(r.journal, observation.event(r.step.ID), false); saveErr != nil {
			return errors.Join(err, saveErr)
		}
	}
	if err != nil {
		return err
	}
	return verifyForeground(ctx, r.session, app)
}

// navigationScope is read-only; an overlay or foreign app vetoes a model tap.
func (r stepRecovery) navigationScope(ctx context.Context) error {
	if err := verifyForeground(ctx, r.session, r.journal.Assignment.Job.AppID); err != nil {
		return err
	}
	if ui, ok := r.session.(alertSession); ok {
		alert, err := ui.CurrentAlert(ctx)
		if err != nil {
			return err
		}
		if alert != nil {
			return errNewOverlay
		}
	}
	return nil
}

func (r stepRecovery) navigate(ctx context.Context, label string) error {
	state := &r.journal.VisualRecovery
	caption, observed := r.liveLabels[label]
	live := observed && protocol.LiveNavigationTabLabel(caption) && r.liveNavigationEnabled()
	if (!live && !slices.Contains(r.navigationLabels(), label)) || slices.Contains(state.Navigation, label) {
		return errInterrupted
	}
	probe, stopProbe := context.WithTimeout(ctx, 12*time.Second)
	defer stopProbe()
	latest, err := scopedScreenshot(probe, r.session, r.journal.Assignment.Job.AppID)
	if err != nil {
		if probe.Err() != nil || errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrAppNotForeground) {
			return err
		}
		return errVisualUnavailable
	}
	if !sameRecoveryView(r.observation, latest) {
		state.Outcome = "screen-changed"
		return r.executor.append(r.journal, "recovery", r.step.ID, "截图显示当前页面发生变化，已跳过旧导航建议。", false)
	}
	var locator protocol.Locator
	if live {
		tabs, readErr := r.currentTabs(probe)
		if readErr != nil {
			return readErr
		}
		var found bool
		locator, found = tabs[caption]
		if !found {
			state.Outcome = "action-unavailable"
			return r.executor.append(r.journal, "recovery", r.step.ID, "原页面上的导航页签已不可用，重新核对原步骤。", false)
		}
	} else {
		switch r.journal.Assignment.Job.Platform {
		case protocol.Android:
			locator = protocol.Locator{Using: "-android uiautomator", Value: fmt.Sprintf(`new UiSelector().text("%s");new UiSelector().description("%s")`, label, label)}
		case protocol.IOS:
			locator = protocol.Locator{Using: "-ios predicate string", Value: fmt.Sprintf(`visible == 1 AND enabled == 1 AND (label == "%s" OR name == "%s")`, label, label)}
		default:
			return errInterrupted
		}
	}
	// Bind the unique control to the freshly checked page.
	target, err := readProof(probe, r.session, r.journal.Assignment.Job.AppID, locator, nil, true)
	if err != nil {
		return err
	}
	if target == nil {
		state.Outcome = "action-unavailable"
		return r.executor.append(r.journal, "recovery", r.step.ID, "手机上未找到唯一可见的已授权导航入口，重新观察。", false)
	}
	if err := r.navigationScope(probe); err != nil {
		return err
	}
	state.Navigation = append(state.Navigation, label)
	state.LastAction, state.Pending = "navigate:"+label, true
	message := "已记录导航意图，定位到唯一的“" + label + "”入口。"
	if live && caption != label {
		message = fmt.Sprintf("已记录导航意图，已定位到第 %d 轮现场核实的唯一页签。", state.Round)
	}
	if err := r.useAttempt(message); err != nil {
		return err
	}
	// A slow screenshot or journal sync must not consume the tap's allowance.
	action, stopAction := context.WithTimeout(ctx, 12*time.Second)
	defer stopAction()
	if live {
		// The durable intent can take time to save. Resolve the role again
		// before dispatch; no element reference survives that boundary.
		tabs, readErr := r.currentTabs(action)
		if readErr == nil && tabs[caption] == locator {
			target, readErr = readProof(action, r.session, r.journal.Assignment.Job.AppID, locator, nil, true)
		} else {
			target = nil
		}
		if readErr == nil && target != nil {
			readErr = r.navigationScope(action)
		}
		if readErr != nil || target == nil {
			state.Pending, state.Outcome = false, "action-unavailable"
			if err := r.executor.append(r.journal, "recovery", r.step.ID, "点击前未能再次核实现场页签，本轮未点击。", false); err != nil {
				return err
			}
			return readErr
		}
	}
	if err := r.session.Tap(action, target.Ref); err != nil {
		if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) &&
			!errors.Is(err, ErrDeviceDisconnected) && !errors.Is(err, ErrSessionLost) {
			// Pending makes the next observation read-only, even across a restart.
			return r.executor.append(r.journal, "recovery", r.step.ID, "导航回执超时，正在重新读取原步骤的目标。", false)
		}
		return err
	}
	state.AppliedRound, state.Pending = state.Round, false
	state.Outcome = "target-still-missing"
	return r.executor.Store.Save(r.journal)
}

// Local reads have their own bounded allowance. An unchanged frame must not
// spend the last recovery action that a newly visible page may still need.
func (r stepRecovery) canRecheckScene() bool {
	return r.journal.VisualRecovery.LocalRechecks < min(3, r.policy().MaxAttempts)-1
}

func (r stepRecovery) recheckScene() error {
	r.journal.VisualRecovery.LocalRechecks++
	return r.executor.append(r.journal, "recovery", r.step.ID, "当前步骤已分析过这个画面，继续在手机上核对原目标。", false)
}

func missingProof(err error) bool {
	return errors.Is(err, errMissing) || interruptedPageRead(err)
}

// Appium can report an underlying control as displayed after an in-app dialog
// has covered it. Both a positive and a negative observation need a current view.
func (r stepRecovery) checkObservedView(ctx context.Context, element *Element, observed error) (*Element, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	ui, ok := r.session.(alertSession)
	if !ok || (observed != nil && !missingProof(observed)) || errors.Is(observed, ErrSessionLost) || errors.Is(observed, ErrDeviceDisconnected) {
		return element, observed
	}
	alert, err := ui.CurrentAlert(ctx)
	if err != nil {
		return nil, err
	}
	if alert != nil {
		return nil, errNewOverlay
	}
	if err := verifyForeground(ctx, r.session, r.journal.Assignment.Job.AppID); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return element, observed
}

func (r stepRecovery) waitForCurrentView(ctx context.Context, timeout time.Duration, expected *string, unique bool) (*Element, error) {
	probe, stop := context.WithTimeout(ctx, timeout)
	element, observed := waitProof(probe, r.goalSession(), r.journal.Assignment.Job.AppID, r.step.Target, expected, unique)
	stop()
	// The probe's timeout may be the negative observation itself. Check the
	// surrounding view under the still-live case context before accepting it.
	return r.checkObservedView(ctx, element, observed)
}

// Every recovery turn starts with the original assertion. A model cannot
// change its locator, expected value, or the application's foreground scope.
func (r stepRecovery) find(ctx context.Context, timeout time.Duration, expected *string, unique bool) (*Element, error) {
	for changedDialogs := 0; ; {
		element, err := r.findInApp(ctx, timeout, expected, unique)
		if errors.Is(err, errNewOverlay) && ctx.Err() == nil && r.journal.PendingStep == "" && !r.journal.VisualRecovery.Pending &&
			changedDialogs < max(1, r.policy().MaxAttempts) {
			changedDialogs++
			if err := r.executor.append(r.journal, "recovery", r.step.ID, "读取控件时弹窗发生变化，已丢弃旧结果并重新核对原步骤。", false); err != nil {
				return nil, err
			}
			continue
		}
		if !errors.Is(err, ErrAppNotForeground) || ctx.Err() != nil || !r.policy().Reactivate ||
			r.journal.PendingStep != "" || r.journal.VisualRecovery.Pending ||
			r.journal.RecoveryAttempts >= r.policy().MaxAttempts {
			return element, err
		}
		used := r.journal.RecoveryAttempts
		if proof, err := r.foreground(ctx); err != nil || proof != nil {
			return proof, err
		}
		if r.journal.RecoveryAttempts == used {
			// The operator may have returned before reactivation was needed.
			// Charge that interruption too so a flapping foreground is bounded.
			if err := r.useAttempt("读取控件时曾离开目标应用，已回到前台，重新核对原步骤。"); err != nil {
				return nil, err
			}
		}
	}
}

// Drivers can match a read-only target and exclude overlays in one fresh observation.
var ErrSeparateObservation = errors.New("use the separate foreground and dialog checks")

type assertionReader interface {
	ReadAssertion(context.Context, protocol.Locator) ([]Element, error)
}

func (r stepRecovery) observeStep(ctx context.Context, timeout, readBudget time.Duration, expected *string, unique bool) (*Element, error) {
	poll := func(observe func(context.Context) (*Element, error)) (*Element, error) {
		window, stop := context.WithTimeout(ctx, timeout)
		defer stop()
		read := window
		if readBudget > timeout {
			var finish context.CancelFunc
			read, finish = context.WithTimeout(ctx, readBudget)
			defer finish()
		}
		return pollProofWhile(read, window, func() (*Element, error) { return observe(read) })
	}
	goalSession := r.goalSession()
	if reader, ok := goalSession.(assertionReader); ok && !unique && !r.journal.VisualRecovery.Pending {
		element, err := poll(func(probe context.Context) (*Element, error) {
			elements, err := reader.ReadAssertion(probe, r.step.Target)
			if err != nil {
				return nil, err
			}
			return matchingElement(elements, expected, false)
		})
		if !errors.Is(err, ErrSeparateObservation) && !errors.Is(err, ErrAppNotForeground) {
			return element, err
		}
	}
	if r.journal.VisualRecovery.Pending {
		if err := r.navigationScope(ctx); err != nil {
			return nil, err
		}
	} else if proof, err := r.foreground(ctx); err != nil || proof != nil {
		return proof, err
	}
	element, err := poll(func(probe context.Context) (*Element, error) {
		return observeTarget(probe, goalSession, r.journal.Assignment.Job.AppID, r.step.Target, expected, unique)
	})
	return r.checkObservedView(ctx, element, err)
}

// Only a navigation prerequisite may be satisfied by arriving early. The
// destination must be unambiguous and the entry control absent in the same view.
func (r stepRecovery) checkNavigationDestination(ctx context.Context, timeout time.Duration) error {
	step, j := r.step, r.journal
	if step.Purpose != "navigation" || step.Action != "tap" || step.After == nil || step.Target == *step.After ||
		step.ManualVerification != "" || step.Permission != nil || step.Picker != nil || step.ExternalCompletion != nil || step.RepeatSafe ||
		j.PendingStep != "" || j.HandoffChallenge != "" {
		return nil
	}
	probe, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	expected := tapExpectedText(j, step)
	frame, err := markerFrame(probe, r.session, j, []protocol.Locator{*step.After, step.Target}, expected)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrAppNotForeground) || errors.Is(err, context.Canceled) {
		return err
	}
	if err != nil || probe.Err() != nil || len(frame) != 2 || len(frame[1]) != 0 {
		return nil
	}
	found, err := matchingElement(frame[0], expected, true)
	if err == nil && found != nil && found.Ref != "" {
		return errNavigationAlreadyOpen
	}
	return nil
}

func (r stepRecovery) findInApp(ctx context.Context, timeout time.Duration, expected *string, unique bool) (*Element, error) {
	app := r.journal.Assignment.Job.AppID
	state := &r.journal.VisualRecovery
	retriedRead := false
	readBudget := timeout
	var unresolved error
	for ctx.Err() == nil && unresolved == nil {
		element, err := r.observeStep(ctx, timeout, readBudget, expected, unique)
		readBudget = timeout
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if r.journal.PendingStep == "" && !retriedRead && interruptedPageRead(err) {
			// A full hierarchy read can take longer than the normal polling
			// window. Only the existing local retry gets this extra time.
			retriedRead = true
			readBudget = max(timeout, 20*time.Second)
			if err := r.executor.append(r.journal, "recovery", r.step.ID, "页面读取中断，正在本机重新读取并核对当前步骤。", false); err != nil {
				return nil, err
			}
			continue
		}
		if !missingProof(err) {
			if err == nil && element != nil && state.Pending {
				// We only know the original target is present. Do not attribute
				// that to a tap whose outcome was never acknowledged.
				state.Pending = false
				err = r.executor.Store.Save(r.journal)
			}
			return element, err
		}
		if state.Pending {
			unresolved = errInterrupted
			break
		}
		if err == errTextMismatch {
			return nil, err
		}
		if destination := r.checkNavigationDestination(ctx, timeout); destination != nil {
			return nil, destination
		}
		// A completed negative observation can fail an assertion. A timeout or
		// unreadable tree cannot, even if the visual budget is exhausted.
		lastObservation := err
		if err := r.executor.append(r.journal, "recovery", r.step.ID, "本轮读取未能定位步骤目标，正在检查可用的恢复方式。", false); err != nil {
			return nil, err
		}
		assessment, err := r.assess(ctx, "missing-target", nil)
		if errors.Is(err, errSeenRecoveryScene) {
			if !r.canRecheckScene() {
				unresolved = lastObservation
				break
			}
			if err := r.recheckScene(); err != nil {
				return nil, err
			}
			continue
		}
		if err == errVisualUnavailable {
			if err := r.navigationScope(ctx); err != nil {
				return nil, err
			}
			element, proofErr := r.waitForCurrentView(ctx, timeout, expected, unique)
			if proofErr == nil || !missingProof(proofErr) {
				return element, proofErr
			}
			unresolved = err
			break
		}
		if err != nil {
			return nil, err
		}
		// The signed destination can already be visible after the model returns.
		if assessment.Decision == "navigate" || assessment.Decision == "report" {
			if destination := r.checkNavigationDestination(ctx, timeout); destination != nil {
				return nil, destination
			}
		}
		switch assessment.Decision {
		case "wait":
			state.LastAction, state.Outcome, state.AppliedRound = "wait", "target-still-missing", state.Round
			if err := r.useAttempt("等待界面稳定后按原定位核对。"); err != nil {
				return nil, err
			}
		case "navigate":
			// Re-observe after the network round trip. The operator may have
			// already reached the target while cloud inference was running.
			action, stop := context.WithTimeout(ctx, 12*time.Second)
			if err = r.navigationScope(action); err == nil {
				element, err = observeTarget(action, r.goalSession(), app, r.step.Target, expected, unique)
				element, err = r.checkObservedView(action, element, err)
			}
			stop()
			if element == nil && err == nil {
				err = r.navigate(ctx, assessment.TargetText)
			}
			if !state.Pending && (errors.Is(err, errNewOverlay) || (errors.Is(err, ErrAppNotForeground) && r.policy().Reactivate)) {
				state.Outcome = "screen-changed"
				if err := r.executor.append(r.journal, "recovery", r.step.ID, "视觉判断期间前台应用或弹窗发生变化，已丢弃旧指令并重新核对原步骤。", false); err != nil {
					return nil, err
				}
				continue
			}
			if err != nil {
				return nil, err
			}
			if element != nil {
				return element, nil
			}
		case "report":
			// The phone can change while the model is responding. Its report
			// cannot settle the assertion without a final local observation.
			element, err := r.waitForCurrentView(ctx, timeout, expected, unique)
			if !missingProof(err) || err == errTextMismatch {
				return element, err
			}
			if assessment.Disposition == "" {
				unresolved = err
				break
			}
			// The approved case step, not a temporary locator for a tap, must be an assertion.
			assigned := r.journal.Assignment.Job.Steps[r.journal.Checkpoint]
			if assessment.Disposition == assertionReviewKind && r.executor.Handoff != nil &&
				(assigned.Action == "assertVisible" || assigned.Action == "assertText") {
				if err := wait(ctx, 750*time.Millisecond); err != nil {
					return nil, err
				}
				element, err = r.waitForCurrentView(ctx, timeout, expected, unique)
				if !missingProof(err) || err == errTextMismatch {
					return element, err
				}
				return nil, &HumanChallenge{Kind: assertionReviewKind}
			}
			if assessment.Disposition != "pairing-button" || r.executor.Handoff == nil ||
				(r.step.Action != "wait" && r.step.Action != "assertVisible" && r.step.Action != "assertText") {
				unresolved = errVisualReview
				break
			}
			// Only ask for the physical action while the same app screen still
			// calls for it. Keep a stale recommendation in the report.
			probe, cancel := context.WithTimeout(ctx, 4*time.Second)
			latest, err := captureScoped(probe, r.session, r.navigationScope)
			cancel()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrAppNotForeground) || errors.Is(err, errNewOverlay) {
				return nil, err
			}
			if err != nil || !sameRecoveryView(r.observation, latest) {
				return nil, errVisualReview
			}
			return nil, &HumanChallenge{Kind: "pairing-button"}
		default:
			unresolved = lastObservation
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if reader, ok := r.session.(interface{ CheckReadablePage(context.Context) error }); ok && unresolved == errMissing {
		verify, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		if err := reader.CheckReadablePage(verify); err != nil {
			return nil, err
		}
		// The entry may have appeared while checking page readability.
		element, err := observeTarget(verify, r.goalSession(), app, r.step.Target, expected, unique)
		element, err = r.checkObservedView(verify, element, err)
		if element != nil || err != nil {
			return element, err
		}
	}
	// Only a missing entry or unconfirmed recovery tap reaches this read-only
	// exit. Device, journal and session errors take their own paths above.
	if destination := r.checkNavigationDestination(ctx, timeout); destination != nil {
		return nil, destination
	}
	return nil, unresolved
}
