package runner

import (
	"context"
	"errors"
	"huahuo.dev/harness/runner/internal/goalmedia"
	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"log"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

var goalTag = regexp.MustCompile("^QA[a-f0-9]{8}$")
var maskedIdentity = regexp.MustCompile(`[0-9]{2,4}[*•·xX]{2,8}[0-9]{2,4}`)
var privateGoal = regexp.MustCompile("(?i)密码|验证码|手机号|身份证|序列号|\\bSN\\b|[a-z]{2,}[0-9]{5,}|password|passcode|otp|credential|[0-9]{6,}|@")
var restrictedGoal = regexp.MustCompile("(?i)删除|清空|移除|注销|断开连接|连接设备|联系客服|复制序列号|长按语音|长按口述|剪贴板|粘贴识别|粘帖识别|登录|账号|购买|支付|订阅|发布|发送|共享|分享|授权|允许|绑定|卸载|退出|录音|录制|相机|拍照|上传|隐私|同意|同步|登录|delete|remove|purchase|logout|login|send|share|grant|allow|publish|camera|record|upload|agree")
var commitGoal = regexp.MustCompile("(?i)保存|提交|确认|确定|完成|save|submit|confirm|done")

type GoalCheckpoint struct {
	rowBaseline     [32]byte
	recheck         bool
	reconnected     bool
	interrupted     bool
	preflight       *protocol.GoalControl
	protectedFields [32]byte
	privateOrigin   [32]byte
	grant           goalGrant
	Media           mediaState `json:"media,omitempty"`
	previousInputs  []string
	ownedDraft      bool
	discardAllowed  bool
	Version         string                   `json:"version"`
	Receipt         protocol.GoalObservation `json:"receipt"`
	Unverified      string                   `json:"unverified,omitempty"`
	Inputs          []string                 `json:"inputs,omitempty"`
	Restored        bool                     `json:"restored,omitempty"`
	LastSave        string                   `json:"lastSave,omitempty"`
	OpenedSave      string                   `json:"openedSave,omitempty"`
	Replacing       bool                     `json:"replacing,omitempty"`
	SaveSeq         int                      `json:"saveSeq,omitempty"`
	Pending         *protocol.GoalAction     `json:"pending,omitempty"`
}
type goalCloud interface {
	FinishGoal(context.Context, protocol.Lease, bool) error
	GoalExchange(context.Context, protocol.GoalExchange) (protocol.GoalReply, error)
}
type goalPhone interface {
	GoalApp() string
	GoalFrame(context.Context) ([]protocol.GoalControl, error)
	GoalVersion(context.Context) (string, error)
	GoalTap(context.Context, protocol.GoalControl) error
	GoalLaunch(context.Context) error
	GoalShot(context.Context) (string, error)
}

func publicGoal(items []protocol.GoalControl, tag string, frame int) []protocol.GoalControl {
	out := make([]protocol.GoalControl, len(items))
	for i, c := range items {
		c.ID = strconv.Itoa(frame) + "." + strconv.Itoa(i+1)
		if c.Kind == "input" || c.Kind == "custom" {
			c.Region = "field"
		} else if c.Bounds[1] < 130 {
			c.Region = "header"
		} else {
			c.Region = "content"
		}
		if c.Kind == "StaticText" && !c.Disabled && c.Region == "content" && c.Role == "" && !c.Tap &&
			utf8.RuneCountInString(c.Label) >= 24 && c.Bounds[3]-c.Bounds[1] >= 32 && strings.ContainsAny(c.Label, "。！？.!?") &&
			!privateGoal.MatchString(c.Label) && !strings.Contains(c.Label, tag) {
			c.Paragraph = true
			c.Label = "可见段落"
			c.Tap = false
		}
		if c.Hint != "" && (privateGoal.MatchString(c.Hint) || restrictedGoal.MatchString(c.Hint) || len([]rune(c.Hint)) > 96 || strings.Contains(c.Hint, "\n")) {
			c.Hint = "已隐藏"
			c.Disabled = true
		}
		if strings.Contains(c.Label, "验证码") || strings.Contains(c.Label, "手机号") {
			c.Label = "验证码"
			c.Tap = false
		} else if (privateGoal.MatchString(c.Label) || maskedIdentity.MatchString(c.Label)) && !strings.HasPrefix(c.Label, tag) {
			c.Label = "已隐藏"
			c.Tap = false
		} else if strings.Contains(c.Label, tag) {
			lines := strings.Split(c.Label, "\n")
			var own []string
			for _, line := range lines {
				line = strings.TrimSpace(line)
				if strings.HasPrefix(line, tag+"-") && goalValue.MatchString(line) {
					own = append(own, line)
				}
			}
			if len(own) == 0 || ((c.Kind == "input" || c.Kind == "custom") && (len(own) != 1 || c.Label != own[0])) {
				c.Label = "已隐藏"
				c.Tap = false
			} else {
				c.Label = strings.Join(own, " ")
			}
		} else if len([]rune(c.Label)) > 40 || strings.Contains(c.Label, "\n") || (c.Kind == "input" || c.Kind == "custom" && c.Hint != "") && c.Label != "" {
			c.Label = "已隐藏"
			c.Tap = false
		}
		if localDismiss(items, c) && c.Role == "" {
			c.Role = "dismiss"
		}
		if c.Disabled || c.IconHint || c.Label == "已隐藏" || blockedGoalLabel(c) {
			c.Tap = false
		}
		if c.Label == "已隐藏" {
			c.IconHint = false
			c.Paragraph = false
		}
		out[i] = c
	}
	return out
}

func (s Service) runGoal(ctx context.Context, j Journal, device protocol.Device, driver Driver) (Journal, error) {
	a := j.Assignment
	finish := func(reason string, review bool) (Journal, error) {
		verdict := "inconclusive"
		if review {
			verdict = "needs-review"
		}
		j.Result = &protocol.Result{Verdict: verdict, Message: reason}
		return j, s.Store.Save(&j)
	}
	client, ok := s.Cloud.(goalCloud)
	if !ok || !s.SupportsGoals {
		return finish("执行器未启用自主测试", false)
	}
	session, err := openGoalSession(ctx, driver, device, &j)
	if err != nil {
		return finish("设备会话不可用", j.Goal != nil && j.Goal.Pending != nil)
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 8*time.Second)
		defer stop()
		if session != nil {
			session.Close(cleanup)
		}
	}()
	phone, ok := session.(goalPhone)
	if surface, yes := session.(interface{ GoalSurface() *android.GoalSurface }); yes {
		phone = surface.GoalSurface()
		ok = true
	}
	if !ok {
		return finish("缺少设备适配", false)
	}
	if identified, ok := session.(IdentifiedSession); ok {
		j.SessionID = identified.SessionID()
	}
	version, err := phone.GoalVersion(ctx)
	if err != nil {
		return finish("未核实应用版本", false)
	}
	if j.Goal == nil {
		j.Goal = &GoalCheckpoint{Version: version}
		cp := j.Goal
		for _, other := range s.goalHistory {
			if other.Assignment.HardwareHash != a.HardwareHash || other.Assignment.Job.AppID != a.Job.AppID ||
				other.Goal == nil || other.Goal.Version != version || other.Goal.LastSave != "" || other.Result == nil {
				continue
			}
			for _, v := range other.Goal.Inputs {
				if goalValue.MatchString(v) && containsValue(other.Goal.Receipt.Items, v) {
					cp.previousInputs = append(cp.previousInputs, v)
				}
			}
		}
	}
	cp := j.Goal
	if media, ok := phone.(goalMediaPhone); ok {
		cp.grant = localGrant(a)
		if cp.grant.FixtureTag == a.Job.Goal.Tag || goalmedia.RegisteredImage(cp.grant.FixtureRoot, cp.grant.FixtureTag) {
			if adapter, ok := phone.(interface{ GoalPhotoTag(string) }); ok {
				adapter.GoalPhotoTag(cp.grant.FixtureTag)
			}
		} else {
			cp.grant.FixtureTag = ""
		}
		if cp.grant.Recording && cp.grant.Microphone && !cp.Media.UsedAudio {
			if recorder, ok := phone.(interface{ GoalRecordingSource(string) }); ok {
				dir, err := goalmedia.Create(s.Store.dir, a.Job.Goal.Tag)
				if err == nil {
					cp.grant.sourceDir = dir
					recorder.GoalRecordingSource(dir)
					defer goalmedia.Cleanup(s.Store.dir, a.Job.Goal.Tag)
				}
			}
		}
		if cp.grant.FixtureSHA256 != "" {
			media.GoalFixture(cp.grant.FixtureSHA256)
		}
	}
	if version != cp.Version {
		return finish("应用版本变化", true)
	}
	tag := a.Job.Goal.Tag
	resumed := cp.Receipt.Frame > 0 && cp.Pending == nil
	if cp.Pending != nil {
		// A crash may have happened after the hardware action but before its
		// receipt was persisted. Never arm a second capture on restore.
		if cp.recoverMediaIntent() {
			return finish("采集操作中断，停止状态待核实", true)
		}
		if err := reconcileGoal(ctx, session, phone, cp, tag); err != nil {
			return finish("操作回执缺失", true)
		}
		if err := s.Store.Save(&j); err != nil {
			return j, err
		}
	}
	if resumed {
		// The durable outcome may still be awaiting delivery. Preserve its
		// original frame and send it before any new observation.
		cp.recheck = true
	}
	if cp.Receipt.Frame == 0 {
		if err := waitForGoalDevice(ctx, client, a, session, phone, cp, tag); err != nil {
			return finish("未读到目标应用窗口", false)
		}
		if err := s.Store.Save(&j); err != nil {
			return j, err
		}
	}
	for ctx.Err() == nil {
		req := protocol.GoalExchange{Lease: a.Lease(), HardwareHash: a.HardwareHash, ConnectionID: a.ConnectionID, Receipt: cp.Receipt}
		reply, err := client.GoalExchange(ctx, req)
		if err != nil {
			if hasStatus(err, 409) {
				return finish("租约失效", cp.Pending != nil)
			}
			cp.interrupted = true
			if wait(ctx, time.Second) != nil {
				break
			}
			continue
		}
		// The previous receipt is durable and no new command was taken
		// from the lost response. Revalidate the next action as usual.
		if cp.interrupted {
			cp.interrupted = false
			cp.reconnected = true
		}
		if cp.recheck && !reply.Stop {
			cp.recheck = false
			if reply.Action == nil {
				if err := refreshGoal(ctx, session, phone, cp, tag); err != nil {
					return finish("恢复后无法核实现场", true)
				}
				if err := s.Store.Save(&j); err != nil {
					return j, err
				}
				resumed = false
				cp.reconnected = false
				continue
			}
		}
		if reply.Stop {
			return finish("探索结束", cp.Receipt.Event == "stopUnconfirmed")
		}
		cmd := reply.Action
		if cmd == nil {
			if wait(ctx, 120*time.Millisecond) != nil {
				break
			}
			continue
		}
		if cmd.Seq != cp.Receipt.Seq+1 || cmd.Frame != cp.Receipt.Frame {
			return finish("过期操作", true)
		}
		cp.Pending = cmd
		if err := s.Store.Save(&j); err != nil {
			return j, err
		}
		if resumed {
			resumed = false
			if err := refreshGoal(ctx, session, phone, cp, tag); err != nil {
				return finish("恢复时操作结果待核对", true)
			}
			cp.Receipt.Seq = cmd.Seq
			cp.Receipt.Error = "重连后现场已更新，原指令未执行"
			cp.Pending = nil
			if err := s.Store.Save(&j); err != nil {
				return j, err
			}
			continue
		}
		started := time.Now()
		if err := applyGoal(ctx, session, phone, cp, tag); err != nil {
			if ctx.Err() != nil {
				return j, nil
			}
			log.Printf("goal %s step %d (%s) needs reconciliation: %v", a.Job.RunID, cmd.Seq, cmd.Op, err)
			if err := reconcileGoal(ctx, session, phone, cp, tag); err != nil {
				if !goalDisconnected(err) || cp.Media.Private || cp.Media.StartedCamera || cp.Media.StartedPicker {
					return finish("操作结果待确认", true)
				}
				next, nextPhone, e := s.reconnectGoal(ctx, driver, device, &j, session)
				if e != nil {
					session = nil
					return finish("设备连接中断，操作结果待确认", true)
				}
				session, phone = next, nextPhone
				if e = reconcileGoal(ctx, session, phone, cp, tag); e != nil {
					return finish("重连后操作结果待确认", true)
				}
				cp.Receipt.Recovered = true
			}
		}
		if cp.reconnected {
			cp.Receipt.Recovered = true
			cp.reconnected = false
		}
		cp.Receipt.ElapsedMs = time.Since(started).Milliseconds()
		cp.Pending = nil
		if err := s.Store.Save(&j); err != nil {
			return j, err
		}
	}
	return j, nil
}

func readGoal(ctx context.Context, session Session, phone goalPhone, cp *GoalCheckpoint, tag string, launch bool) error {
	lock, ok := session.(interface {
		IsLocked(context.Context) (bool, error)
	})
	if !ok {
		return errors.New("无法确认锁屏状态")
	}
	locked, err := lock.IsLocked(ctx)
	if err != nil || locked {
		return errors.New("手机未解锁")
	}
	if touch, ok := phone.(interface{ GoalTouch(context.Context) error }); ok {
		if err := touch.GoalTouch(ctx); err != nil {
			return err
		}
	}
	app, err := session.Foreground(ctx)
	if err != nil {
		return err
	}
	if app != phone.GoalApp() && !launch {
		if cp.Pending != nil || cp.recheck {
			return errors.New("恢复期间前台已变化")
		}
		if cp.Restored || app == "" || app == "com.apple.springboard" || cp.Pending != nil && cp.Pending.Op == "type" {
			return errors.New("前台窗口已变化")
		}
		cp.Restored = true
		launch = true
	}
	if app != phone.GoalApp() && launch {
		if err := phone.GoalLaunch(ctx); err != nil {
			return err
		}
		if err := wait(ctx, 600*time.Millisecond); err != nil {
			return err
		}
	}
	var raw []protocol.GoalControl
	if adapter, ok := phone.(interface {
		GoalPreflight(context.Context, protocol.GoalControl) ([]protocol.GoalControl, error)
	}); ok && cp.preflight != nil {
		raw, err = adapter.GoalPreflight(ctx, *cp.preflight)
	} else {
		raw, err = phone.GoalFrame(ctx)
	}
	if err != nil {
		return err
	}
	cp.Receipt.Frame++
	if cp.Media.CompoundOpened && cp.returnedFromPrivate(raw, tag) {
		cp.Media.CompoundOpened = false
		cp.privateOrigin = [32]byte{}
	}
	if cp.Media.CompoundOpened {
		raw = privateNavigation(raw)
		if raw == nil {
			return errors.New("无法安全确认私密页面的导航区域")
		}
	}
	cp.Receipt.Items = publicGoal(raw, tag, cp.Receipt.Frame)
	cp.checkProtectedFields(raw)
	cp.checkFixture(ctx, phone)
	cp.compareRows(raw)

	cp.ownedDraft = ownsGoalDraft(raw, cp.previousInputs)
	cp.discardAllowed = cp.discardAllowed && !cp.ownedDraft
	for i, c := range cp.Receipt.Items {
		if c.Label == "不保存" {
			cp.Receipt.Items[i].Tap = c.Tap && cp.discardAllowed
		}
	}
	cp.constrain(cp.Receipt.Items)
	cp.Receipt.Version = cp.Version
	return nil
}

func applyGoal(ctx context.Context, session Session, phone goalPhone, cp *GoalCheckpoint, tag string) error {
	cmd := cp.Pending
	prev := cp.Receipt
	cp.Receipt.Seq = cmd.Seq
	cp.Receipt.Recovered = false
	cp.Receipt.Error = ""
	cp.Receipt.Shot = ""
	cp.Receipt.Applied = false
	cp.Receipt.Event = ""
	cp.Receipt.ElapsedMs = 0
	if cmd.Op == "wait" {
		if err := wait(ctx, 500*time.Millisecond); err != nil {
			return err
		}
	}
	if handled, err := tryLocalNavigation(ctx, session, phone, cp, tag); handled {
		return err
	}
	if cmd.Op == "tap" {
		for _, c := range prev.Items {
			if c.ID == cmd.ID && c.Tap && !c.Disabled && c.Role == "" && c.Kind == "StaticText" && !commitGoal.MatchString(c.Label) && !restrictedGoal.MatchString(c.Label) {
				cp.preflight = &c
			}
		}
	}
	partial := cp.preflight != nil
	err := readGoal(ctx, session, phone, cp, tag, false)
	cp.preflight = nil
	if err != nil {
		return err
	}
	switch cmd.Op {
	case "observe", "wait":
		if cp.Unverified != "" && containsValue(cp.Receipt.Items, cp.Unverified) {
			cp.Unverified = ""
		}
		return nil
	case "look":
		cp.Receipt.Error = "当前控件无法安全观察"
		if cp.sensitive() || slices.ContainsFunc(cp.Receipt.Items, func(c protocol.GoalControl) bool {
			return c.Kind == "input" || c.Kind == "custom" || c.Role == "identity"
		}) {
			return nil
		}
		visual, ok := phone.(interface {
			GoalShape(context.Context, protocol.GoalControl) (string, error)
		})
		if !ok {
			return nil
		}
		for _, old := range prev.Items {
			if old.ID != cmd.ID || !old.IconHint || old.Disabled || old.Tap {
				continue
			}
			current, ok := liveGoalControl(old, cp.Receipt.Items, cmd.Op)
			if !ok {
				return nil
			}
			shape, err := visual.GoalShape(ctx, current)
			if err != nil || len(shape) != 144 {
				return nil
			}
			for i := range cp.Receipt.Items {
				if cp.Receipt.Items[i].ID == current.ID {
					cp.Receipt.Items[i].Shape = shape
					cp.Receipt.Error = ""
				}
			}
		}
		return nil
	case "capture":
		if cp.sensitive() {
			cp.Receipt.Error = "当前仅允许本地控件证据"
			return nil
		}
		shot, err := phone.GoalShot(ctx)
		if err != nil {
			cp.Receipt.Error = "截图不可用"
			return nil
		}
		cp.Receipt.Shot = shot
		return nil
	case "back":
		cp.Receipt.Error = "请按现场选择唯一安全的返回控件"
		return nil
	case "type", "replace", "tap", "scroll":
		for _, c := range prev.Items {
			if c.ID != cmd.ID {
				continue
			}
			// The keyboard and live banners can insert controls between frames.
			// Rebind by unique semantic identity and check the new native bounds.
			if c.Role == "dismiss" && cmd.Op == "tap" && c.Kind == "Button" {
				for _, oldField := range prev.Items {
					if oldField.Kind != "input" || !goalValue.MatchString(oldField.Label) || !containsValue(cp.Receipt.Items, oldField.Label) {
						continue
					}
					for _, fresh := range cp.Receipt.Items {
						if fresh.Kind == c.Kind && fresh.Role == c.Role && fresh.Label == c.Label && localDismiss(cp.Receipt.Items, fresh) {
							c.Bounds = fresh.Bounds
						}
					}
				}
			}
			current, ok := liveGoalControl(c, cp.Receipt.Items, cmd.Op)
			if !ok {
				break
			}
			c = current
			if cmd.Op == "scroll" {
				adapter, ok := phone.(interface {
					GoalScroll(context.Context, protocol.GoalControl, string) error
				})
				if !ok || !c.Scroll || cp.Media.Private || cp.Media.StartedPicker || cp.Media.StartedCamera {
					break
				}
				if err := adapter.GoalScroll(ctx, c, cmd.Direction); err != nil {
					return err
				}
			} else if cmd.Op == "replace" {
				adapter, ok := phone.(interface {
					GoalReplace(context.Context, protocol.GoalControl, string) error
				})
				if !ok || !cp.canReplace(c, cmd.Value, tag) {
					break
				}
				cp.Replacing = true
				if err := adapter.GoalReplace(ctx, c, cmd.Value); err != nil {
					return err
				}
				cp.Inputs = append(cp.Inputs, cmd.Value)
			} else if cmd.Op == "type" {
				if cp.Unverified != "" || !canType(cp, c, cmd.Value, tag) {
					break
				}
				typed, ok := phone.(interface {
					GoalType(context.Context, protocol.GoalControl, string) error
				})
				if !ok {
					break
				}
				if err := typed.GoalType(ctx, c, cmd.Value); err != nil {
					return err
				}
				cp.Inputs = append(cp.Inputs, cmd.Value)
			} else {
				if !c.Tap || c.Label == "" || !canTap(cp, c, tag) {
					break
				}
				cp.beforeMedia(c)
				if c.Role == "dictate" || c.Role == "record" {
					media, ok := phone.(goalMediaPhone)
					if !ok {
						return errors.New("设备无法本地止录")
					}
					event, err := media.GoalAudio(ctx, c)
					cp.Receipt.Event = event
					if err != nil {
						cp.Receipt.Error = "未核实采集状态"
						if event == "stopUnconfirmed" {
							cp.Receipt.Items = []protocol.GoalControl{}
							return nil
						}
						return err
					}
				} else if err := phone.GoalTap(ctx, c); err != nil {
					return err
				}
				cp.discardAllowed = cp.ownedDraft && c.Label == "返回"
			}
			cp.Receipt.Applied = true
			if err := wait(ctx, 180*time.Millisecond); err != nil {
				return err
			}
			if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
				if cmd.Op == "tap" && cp.grant.PermissionKind != "" {
					handled, permissionErr := cp.resolvePermission(ctx, phone, c)
					if permissionErr != nil {
						return permissionErr
					}
					if handled && wait(ctx, 250*time.Millisecond) != nil {
						return ctx.Err()
					}
				}
				// A navigation animation can temporarily leave WDA without an
				// app tree. Keep the successful action and only retry the read.
				if wait(ctx, 450*time.Millisecond) != nil {
					return err
				}
				if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
					return err
				}
			}
			if cmd.Op == "tap" && cp.Receipt.Event == "" && cp.grant.PermissionKind != "" {
				handled, permissionErr := cp.resolvePermission(ctx, phone, c)
				if permissionErr != nil {
					return permissionErr
				}
				if handled {
					if err := wait(ctx, 250*time.Millisecond); err != nil {
						return err
					}
					if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
						return err
					}
				}
			}
			if cmd.Op == "tap" {
				// Some native surfaces briefly expose the *previous* controls
				// after acknowledging a tap. Poll for the expected role, never
				// click a fallback on that transient frame.
				if want := awaitRole(c.Role); want != "" {
					for n := 0; n < 2 && !rolePresent(cp.Receipt.Items, want); n++ {
						if err := wait(ctx, 240*time.Millisecond); err != nil {
							return err
						}
						if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
							if n == 1 {
								return err
							}
							continue
						}
					}
				}
				cp.afterMedia(c)
			}
			if cmd.Op == "tap" {
				cp.updateOpened(c, prev.Items)
			}
			if cmd.Op == "replace" && (!containsValue(cp.Receipt.Items, cmd.Value) || containsValue(cp.Receipt.Items, c.Label)) {
				return errors.New("替换结果待核对")
			}
			if cmd.Op == "type" && !containsValue(cp.Receipt.Items, cmd.Value) {
				cp.Unverified = cmd.Value
				cp.Receipt.Error = "未能核对写入值"
			}
			return nil
		}
	}
	if partial {
		if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
			return err
		}
	}
	cp.Receipt.Error = "控件变化或不可操作"
	return nil
}

var goalValue = regexp.MustCompile("^QA[a-f0-9]{8}-[a-zA-Z0-9-]{1,64}$")

func containsValue(items []protocol.GoalControl, value string) bool {
	for _, c := range items {
		if c.Label == value {
			return true
		}
	}
	return false
}

func canType(cp *GoalCheckpoint, c protocol.GoalControl, value, tag string) bool {
	if containsValue(cp.Receipt.Items, "已隐藏") || cp.Media.Private || c.Disabled || !goalValue.MatchString(value) || !strings.HasPrefix(value, tag+"-") || containsValue(cp.Receipt.Items, value) {
		return false
	}
	if c.Kind == "input" && c.Label != "" {
		return false
	}
	if c.Kind != "input" && c.Kind != "custom" {
		return false
	}
	if c.Hint != "" {
		return c.Label == ""
	}
	if c.Label != "" && c.Label != "正文" && !strings.HasPrefix(c.Label, tag+"-") {
		return false
	}
	for _, n := range cp.Receipt.Items {
		if n.Kind == "input" && n.Label == "已隐藏" {
			return false
		}
		if n.Kind == "custom" && n.Label != "正文" && n.Label != "" && !strings.HasPrefix(n.Label, tag+"-") {
			return false
		}
	}
	return true
}

func canTap(cp *GoalCheckpoint, c protocol.GoalControl, tag string) bool {
	if c.Label == "不保存" {
		return cp.discardAllowed && c.Tap && !c.Disabled
	}
	if c.Role == "acceptPhoto" || c.Role == "acceptFixture" {
		return c.Tap && !c.Disabled
	}
	if !commitGoal.MatchString(c.Label) {
		return true
	}
	if c.Label != "保存" && c.Label != "Save" {
		return false
	}
	if cp.Media.FixtureInserted && (!cp.Receipt.FixtureVisible || !cp.fixtureOwned() || cp.Receipt.Protected != "" || cp.grant.ExpiresAt <= time.Now().UnixMilli()) {
		return false
	}
	if len(cp.Inputs) == 0 || cp.Unverified != "" {
		return false
	}
	var seen []string
	for _, n := range cp.Receipt.Items {
		if strings.HasPrefix(n.Label, tag+"-") && slices.Contains(cp.Inputs, n.Label) {
			seen = append(seen, n.Label)
		}
	}
	sort.Strings(seen)
	key := strings.Join(seen, "|")
	if key == "" || key == cp.LastSave {
		return false
	}
	if cp.Replacing {
		if len(seen) != len(strings.Split(cp.OpenedSave, "|")) {
			return false
		}
		common := 0
		for _, v := range seen {
			if slices.Contains(strings.Split(cp.OpenedSave, "|"), v) {
				common++
			}
		}
		if common != len(seen)-1 {
			return false
		}
		cp.Replacing = false
	}
	cp.LastSave = key
	cp.SaveSeq = cp.Receipt.Seq
	return true
}

// Only a previously observed test value on this device may be abandoned.
// Any other content, including a partially edited test value, fails closed.
func ownsGoalDraft(items []protocol.GoalControl, previous []string) bool {
	found := false
	for _, c := range items {
		if c.Kind != "input" && c.Kind != "custom" || c.Label == "" {
			continue
		}
		if !slices.Contains(previous, c.Label) {
			return false
		}
		found = true
	}
	return found
}

// A lost receipt is settled by observation, never by replaying the command.
func reconcileGoal(ctx context.Context, session Session, phone goalPhone, cp *GoalCheckpoint, tag string) error {
	cmd := cp.Pending
	if cmd == nil {
		return errors.New("缺少待核对操作")
	}
	if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
		return err
	}
	cp.Receipt.Seq = cmd.Seq
	cp.Receipt.Shot = ""
	cp.Receipt.Event = ""
	cp.Receipt.Recovered = true
	cp.Receipt.Applied = false
	cp.Receipt.Error = "已重新读取，原操作未核实"
	if cmd.Op == "replace" {
		return errors.New("替换回执丢失，禁止重复写入")
	}
	if cmd.Op == "type" {
		if !containsValue(cp.Receipt.Items, cmd.Value) {
			return errors.New("原输入未核实")
		}
		cp.Receipt.Error = "已读回本轮输入，原动作回执缺失"
	}
	if cmd.Op == "tap" && cp.LastSave != "" && cp.SaveSeq == cmd.Seq {
		for _, value := range strings.Split(cp.LastSave, "|") {
			if !containsValue(cp.Receipt.Items, value) {
				return errors.New("提交结果未核实")
			}
		}
	}
	cp.Pending = nil
	return nil
}

func liveGoalControl(old protocol.GoalControl, items []protocol.GoalControl, op string) (protocol.GoalControl, bool) {
	if old.Disabled {
		return protocol.GoalControl{}, false
	}
	var match protocol.GoalControl
	for _, current := range items {
		if current.Disabled || old.IconHint != current.IconHint || old.Kind != current.Kind || old.Role != current.Role || old.Label != current.Label ||
			old.Hint != current.Hint || old.Tap != current.Tap || old.Scroll != current.Scroll || old.Selected != current.Selected {
			continue
		}
		if op != "type" && (old.Focus != current.Focus || old.Bounds != current.Bounds) {
			continue
		}
		if op == "type" && (old.Label != "" || old.Hint == "" && old.Bounds != current.Bounds) {
			continue
		}
		if match.ID != "" {
			return protocol.GoalControl{}, false
		}
		match = current
	}
	return match, match.ID != ""
}
