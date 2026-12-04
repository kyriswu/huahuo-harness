package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"regexp"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func awaitHandoffChange(ctx context.Context, change <-chan struct{}, fallback time.Duration) error {
	_, err := waitHandoffSignal(ctx, change, fallback)
	return err
}

func waitHandoffSignal(ctx context.Context, change <-chan struct{}, fallback time.Duration) (bool, error) {
	timer := time.NewTimer(fallback)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false, ctx.Err()
	case <-change:
		return true, nil
	case <-timer.C:
		return false, nil
	}
}

type handoffReviewTimer struct {
	next             time.Time
	refreshPixels    time.Time
	lastPage         string
	replied          bool
	nextVerification time.Time
	verifications    int
}

func (g *handoffReviewTimer) due(now time.Time, immediate bool) bool {
	if g.next.IsZero() {
		g.next = now.Add(6 * time.Second)
	}
	if !immediate && now.Before(g.next) {
		return false
	}
	// Even a stable hierarchy can render new pixels. Sample it periodically,
	// and always reconsider it on a fresh operator request or return to the app.
	if immediate || !now.Before(g.refreshPixels) {
		g.lastPage = ""
		g.refreshPixels = now.Add(5 * time.Minute)
	}
	g.next = now.Add(time.Minute)
	return true
}

func (g *handoffReviewTimer) verifyDue(now time.Time) bool {
	if g.verifications >= 3 || now.Before(g.nextVerification) {
		return false
	}
	g.verifications++
	g.nextVerification = now.Add(time.Duration(g.verifications*g.verifications) * time.Second)
	return true
}

// Only the pixels occupied by verified, public page labels may leave this Mac.
// Native adapters reject unrecognized/opaque/entry/sensitive content before capture.
type HandoffPageLabel struct {
	Heading bool
	Static  bool
	Text    string
	Bounds  image.Rectangle
}
type HandoffPage struct {
	Width, Height int
	Labels        []HandoffPageLabel
	ScreenPoints  bool
}
type handoffPageSession interface {
	IsLocked(context.Context) (bool, error)
	HandoffPage(context.Context, []string) (*HandoffPage, error)
}

var privateHandoffPage = regexp.MustCompile(`(?i)返回|登录|验证|密码|账号|账户|授权|权限|隐私|会员|权益|订阅|充值|收款|付款|支付|钱包|订单|购买|交易|结算|账单|绑定|刷脸|指纹|银行卡|pay|wallet|purchase|login|account|auth|member|premium|checkout|billing|order|consent|permission|fingerprint`)

func HandoffNavigationLabel(label string) bool {
	return len([]rune(label)) <= 32 && navigationPageName.MatchString(label) && !protocol.ProtectedNavigationAction(label) && !privateHandoffPage.MatchString(label)
}

// Restrict visible text to fixed UI page names known by the product or explicitly
// approved with the case. Dynamic names and values are never taken as public.
func PublicHandoffLabel(text string, approved []string) bool {
	return slices.Contains([]string{"首页", "设置", "设备列表", "帮助中心", "Home", "Settings", "Device List", "Help Center"}, text) ||
		HandoffNavigationLabel(text) && slices.Contains(approved, text)
}

func (j *Journal) resetHandoffNavigation() {
	j.HandoffNavigation, j.HandoffNavArrived = false, false
	j.HandoffNavSent, j.HandoffNavOrigin = "", ""
}

func (p *HandoffPage) digest() string {
	data, _ := json.Marshal(p)
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}
func (e Executor) confirmHandoffNavigation(ctx context.Context, session Session, j *Journal, step protocol.Step) error {
	if j.HandoffNavSent == "" || j.HandoffNavArrived {
		return nil
	}
	probe, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	page, err := handoffPageRead(probe, session, j.Assignment.Job.AppID, approvedHandoffLabels(step, j.Assignment.Job.Recovery))
	if err != nil || page == nil || page.digest() == j.HandoffNavOrigin {
		return nil
	}
	for _, label := range page.Labels {
		if label.Heading && label.Text == j.HandoffNavSent {
			j.HandoffNavArrived = true
			return e.append(j, "recovery", step.ID, "已在手机核对导航后的目标页标题，继续等待本步业务结果。", false)
		}
	}
	return nil
}

func (p *HandoffPage) same(other *HandoffPage) bool {
	return p != nil && other != nil && p.Width == other.Width && p.Height == other.Height && p.ScreenPoints == other.ScreenPoints && slices.Equal(p.Labels, other.Labels)
}
func (p *HandoffPage) image(raw []byte) ([]byte, error) {
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width > 4096 || cfg.Height > 4096 || cfg.Width <= 0 || cfg.Height <= 0 || p.Width <= 0 || p.Height <= 0 || len(p.Labels) == 0 || len(p.Labels) > 30 {
		return nil, errVisualUnavailable
	}
	scale := 1
	if p.ScreenPoints {
		scale = cfg.Width / p.Width
		if scale < 1 || scale > 4 || cfg.Width != p.Width*scale || cfg.Height != p.Height*scale {
			return nil, errVisualUnavailable
		}
	} else if p.Width > cfg.Width || p.Height > cfg.Height {
		return nil, errVisualUnavailable
	}
	src, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	output := image.NewRGBA(src.Bounds())
	draw.Draw(output, output.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	for _, label := range p.Labels {
		b := label.Bounds
		r := image.Rect(b.Min.X*scale, b.Min.Y*scale, b.Max.X*scale, b.Max.Y*scale)
		// Refuse full-screen labels and pixels in system status/navigation bars.
		if r.Empty() || !r.In(src.Bounds()) || r.Min.Y < cfg.Height/20 || r.Max.Y > cfg.Height-cfg.Height/20 || r.Dy() > cfg.Height/8 || r.Dx()*r.Dy() > cfg.Width*cfg.Height/14 {
			return nil, errVisualUnavailable
		}
		draw.Draw(output, r, src, r.Min, draw.Src)
	}
	var out bytes.Buffer
	if err := png.Encode(&out, output); err != nil {
		return nil, err
	}
	if out.Len() > evidenceBytes {
		return nil, errVisualUnavailable
	}
	return out.Bytes(), nil
}

func handoffPageRead(ctx context.Context, session Session, app string, labels []string) (*HandoffPage, error) {
	native, ok := session.(handoffPageSession)
	if !ok {
		return nil, nil
	}
	if err := verifyForeground(ctx, session, app); err != nil {
		return nil, err
	}
	locked, err := native.IsLocked(ctx)
	if err != nil || locked {
		return nil, err
	}
	ui, ok := session.(alertSession)
	if !ok {
		return nil, nil
	}
	var overlay *Alert
	if scoped, ok := session.(interface {
		HandoffAlert(context.Context) (*Alert, error)
	}); ok {
		overlay, err = scoped.HandoffAlert(ctx)
	} else {
		overlay, err = ui.CurrentAlert(ctx)
	}
	if err != nil || overlay != nil {
		return nil, err
	}
	page, err := native.HandoffPage(ctx, labels)
	if err != nil || page == nil || len(page.Labels) == 0 {
		return nil, err
	}
	if err := verifyForeground(ctx, session, app); err != nil {
		return nil, err
	}
	return page, nil
}

func (before *HandoffPage) capture(ctx context.Context, session Session, app string, labels []string) ([]byte, error) {
	raw, err := session.Screenshot(ctx)
	if err != nil {
		return nil, err
	}
	after, err := handoffPageRead(ctx, session, app, labels)
	if err != nil || !before.same(after) {
		return nil, err
	}
	return before.image(raw)
}
func approvedHandoffLabels(step protocol.Step, policy protocol.Recovery) []string {
	var labels []string
	for _, label := range policy.NavigationLabels {
		if !HandoffNavigationLabel(label) || slices.Contains(labels, label) {
			continue
		}
		// The endpoint of the human action cannot itself be a recovery tap.
		if step.Target.Value == label || strings.Contains(step.Target.Value, `"`+label+`"`) || step.ExpectedText != nil && *step.ExpectedText == label {
			continue
		}
		labels = append(labels, label)
	}
	return labels
}
func handoffNavLocator(platform, label string) protocol.Locator {
	if platform == protocol.Android {
		return protocol.Locator{Using: "-android uiautomator", Value: fmt.Sprintf(`new UiSelector().text("%s");new UiSelector().description("%s")`, label, label)}
	}
	return protocol.Locator{Using: "-ios predicate string", Value: fmt.Sprintf(`visible == 1 AND enabled == 1 AND (label == "%s" OR name == "%s")`, label, label)}
}
func (p *HandoffPage) visibleLabels(approved []string) []string {
	var visible []string
	for _, label := range approved {
		n := 0
		actionable := false
		for _, area := range p.Labels {
			if area.Text == label {
				actionable = !area.Static && !area.Heading
				n++
			}
		}
		if n == 1 && actionable {
			visible = append(visible, label)
		}
	}
	return visible
}

var publicHandoffGuidance = []string{
	"请对照这一步的完成条件，确认手机上打开的是用例要求的页面。",
	"请核对实物编号和手机列表中的设备标识，确认是本次分配的设备。",
	"请在当前待办中描述手机上的页面或提示，好让测试继续核对。",
}

var personalHandoff = regexp.MustCompile(`(?i)短信|验证码|密码|口令|支付|付款|付费|开通会员|订阅|银行|授权|同意隐私|认证|指纹|刷脸|面容|登录|登陆|信用卡|passcode|password|otp|sign.?in|log.?in|verif(?:y|ication).?code|payment|checkout|purchase|credit.?card|consent|authori[sz]|biometric|fingerprint|face.?id|touch.?id|one.?time`)

func sensitiveHandoffStep(step protocol.Step) bool {
	value := step.Prompt + " " + step.CompletionDescription + " " + step.Target.Value
	if step.ExpectedText != nil {
		value += " " + *step.ExpectedText
	}
	return personalHandoff.MatchString(value)
}

func (e Executor) reviewHandoff(ctx context.Context, session Session, j *Journal, step protocol.Step, review *handoffReviewTimer, stillOpen func(context.Context) (bool, error)) error {
	if e.HandoffVision == nil || step.Action != "handoff" || sensitiveHandoffStep(step) || j.HandoffChallenge != "" || !leaseToken.MatchString(j.HandoffID) || j.PendingStep != "" ||
		len(j.HandoffViews) >= min(3, j.Assignment.Job.Recovery.MaxAttempts) {
		return nil
	}
	app := j.Assignment.Job.AppID
	approved := approvedHandoffLabels(step, j.Assignment.Job.Recovery)
	ctx, cancel := context.WithDeadline(ctx, time.UnixMilli(j.HandoffUntil))
	defer cancel()
	// The native Android hierarchy can take several seconds per read.
	// Leave room for the scope checks on both sides of the capture.
	snapshot, stop := context.WithTimeout(ctx, 18*time.Second)
	page, err := handoffPageRead(snapshot, session, app, approved)
	if err != nil || page == nil {
		review.lastPage = ""
		stop()
		return nil
	}
	pageKey := page.digest()
	if pageKey == review.lastPage {
		stop()
		return nil
	}
	review.lastPage = ""
	img, err := page.capture(snapshot, session, app, approved)
	stop()
	if err != nil || len(img) == 0 {
		return nil
	}
	review.lastPage = pageKey
	sum := sha256.Sum256(img)
	digest := hex.EncodeToString(sum[:])
	if slices.Contains(j.HandoffViews, digest) {
		return nil
	}
	visible := page.visibleLabels(approved)
	if j.HandoffNavigation {
		visible = nil
	}
	j.HandoffViews = append(j.HandoffViews, digest)
	if err := e.Store.Save(j); err != nil {
		return err
	}
	req := protocol.HandoffVisionRequest{RecheckRevision: j.HandoffViewRevision, StepID: step.ID, DeviceID: j.Assignment.HardwareHash, RequestID: j.HandoffID, CapturedAt: time.Now().UnixMilli(), ScreenScope: "target-app-safe", Screenshot: img, NavigationLabels: visible}
	model, stop := context.WithTimeout(ctx, 12*time.Second)
	assessment, err := e.HandoffVision(model, req)
	stop()
	if err != nil || ctx.Err() != nil {
		return nil
	}
	guide := assessment.Decision == "guide" && slices.Contains(publicHandoffGuidance, assessment.Reason)
	navigate := assessment.Decision == "navigate" && slices.Contains(visible, assessment.TargetText)
	if !guide && !navigate {
		return nil
	}
	// Re-read after the model returns. It cannot declare the human operation
	// done or authorize input into a changed page, an external service or a lock.
	if ok, err := stillOpen(ctx); !ok || err != nil {
		return nil
	}
	fresh, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	current, err := handoffPageRead(fresh, session, app, approved)
	if err != nil || !page.same(current) {
		return nil
	}
	pixels, err := current.capture(fresh, session, app, approved)
	if err != nil || !bytes.Equal(img, pixels) {
		return nil
	}
	if done, err := e.explicitHandoffObserved(fresh, session, j, step, nil); err != nil || done {
		return nil
	}
	if guide {
		return e.append(j, "recovery", step.ID, assessment.Reason, false)
	}
	target, err := readProof(fresh, session, app, handoffNavLocator(j.Assignment.Job.Platform, assessment.TargetText), nil, true)
	if err != nil || target == nil {
		return nil
	}
	// The operator can amend or close the request while the second capture
	// is running. Fence the final action against this specific revision,
	// then recheck the original proof and actionable page on the phone.
	if ok, err := stillOpen(fresh); err != nil || !ok {
		return nil
	}
	if done, err := e.explicitHandoffObserved(fresh, session, j, step, nil); err != nil || done {
		return nil
	}
	check, err := handoffPageRead(fresh, session, app, approved)
	if err != nil || !current.same(check) || fresh.Err() != nil {
		return nil
	}
	// Persist intent before the only possible navigation tap; an ambiguous
	// transport or process exit leaves the original human request waiting.
	j.HandoffNavigation = true
	j.HandoffNavOrigin = page.digest()
	if err := e.append(j, "recovery", step.ID, "已在手机核对本用例批准的页面入口，准备返回并复查原完成条件。", false); err != nil {
		return err
	}
	if err := session.Tap(fresh, target.Ref); err != nil {
		if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
			return err
		}
		return e.append(j, "warning", step.ID, "本次导航结果未确认，正在等待手机显示原完成标志。", false)
	}
	j.HandoffNavSent = assessment.TargetText
	if err := e.Store.Save(j); err != nil {
		return err
	}
	return e.confirmHandoffNavigation(ctx, session, j, step)
}
