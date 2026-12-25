package runner

import (
	"context"
	"errors"
	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var goalTag = regexp.MustCompile("^QA[a-f0-9]{8}$")
var privateGoal = regexp.MustCompile("(?i)密码|验证码|手机号|身份证|password|passcode|otp|credential|[0-9]{6,}|@")
var restrictedGoal = regexp.MustCompile("(?i)删除|清空|移除|注销|登录|账号|购买|支付|订阅|发布|发送|共享|分享|授权|允许|绑定|卸载|退出|录音|录制|相机|拍照|上传|隐私|同意|同步|登录|delete|remove|purchase|logout|login|send|share|grant|allow|publish|camera|record|upload|agree")
var commitGoal = regexp.MustCompile("(?i)保存|提交|确认|确定|完成|save|submit|confirm|done")

type GoalCheckpoint struct {
	Version  string                   `json:"version"`
	Receipt  protocol.GoalObservation `json:"receipt"`
	Inputs   []string                 `json:"inputs,omitempty"`
	Restored bool                     `json:"restored,omitempty"`
	LastSave string                   `json:"lastSave,omitempty"`
	Pending  *protocol.GoalAction     `json:"pending,omitempty"`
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
		if strings.Contains(c.Label, "验证码") || strings.Contains(c.Label, "手机号") {
			c.Label = "验证码"
			c.Tap = false
		} else if privateGoal.MatchString(c.Label) && !strings.HasPrefix(c.Label, tag) {
			c.Label = "已隐藏"
			c.Tap = false
		} else if strings.Contains(c.Label, tag) {
			lines := strings.Split(c.Label, "\n")
			var own []string
			for _, line := range lines {
				if strings.Contains(line, tag) {
					own = append(own, line)
				}
			}
			c.Label = strings.Join(own, " ")
		} else if len([]rune(c.Label)) > 40 || strings.Contains(c.Label, "\n") || c.Kind == "input" && c.Label != "" {
			c.Label = "已隐藏"
			c.Tap = false
		}
		if restrictedGoal.MatchString(c.Label) || c.Disabled {
			c.Tap = false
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
	session, err := driver.Open(ctx, device, a.Job.AppID, false)
	if err != nil {
		return finish("设备会话不可用", j.Goal != nil && j.Goal.Pending != nil)
	}
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 8*time.Second)
		defer stop()
		session.Close(cleanup)
	}()
	phone, ok := session.(goalPhone)
	if surface, yes := session.(interface{ GoalSurface() *android.GoalSurface }); yes {
		phone = surface.GoalSurface()
		ok = true
	}
	if !ok {
		return finish("缺少设备适配", false)
	}
	version, err := phone.GoalVersion(ctx)
	if err != nil {
		return finish("未核实应用版本", false)
	}
	if j.Goal == nil {
		j.Goal = &GoalCheckpoint{Version: version}
	}
	cp := j.Goal
	if version != cp.Version {
		return finish("应用版本变化", true)
	}
	tag := a.Job.Goal.Tag
	if cp.Pending != nil {
		if err := reconcileGoal(ctx, session, phone, cp, tag); err != nil {
			return finish("操作回执缺失", true)
		}
		if err := s.Store.Save(&j); err != nil {
			return j, err
		}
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
			if wait(ctx, time.Second) != nil {
				break
			}
			continue
		}
		if reply.Stop {
			return finish("探索结束", false)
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
		if err := applyGoal(ctx, session, phone, cp, tag); err != nil {
			if ctx.Err() != nil {
				return j, nil
			}
			if err := reconcileGoal(ctx, session, phone, cp, tag); err != nil {
				return finish("操作结果待确认", true)
			}
		}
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
	raw, err := phone.GoalFrame(ctx)
	if err != nil {
		return err
	}
	cp.Receipt.Frame++
	cp.Receipt.Items = publicGoal(raw, tag, cp.Receipt.Frame)
	cp.Receipt.Version = cp.Version
	return nil
}

func applyGoal(ctx context.Context, session Session, phone goalPhone, cp *GoalCheckpoint, tag string) error {
	cmd := cp.Pending
	prev := cp.Receipt
	cp.Receipt.Seq = cmd.Seq
	cp.Receipt.Error = ""
	cp.Receipt.Shot = ""
	cp.Receipt.Applied = false
	if cmd.Op == "wait" {
		if err := wait(ctx, 500*time.Millisecond); err != nil {
			return err
		}
	}
	if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
		return err
	}
	switch cmd.Op {
	case "observe", "wait":
		return nil
	case "capture":
		shot, err := phone.GoalShot(ctx)
		if err != nil {
			cp.Receipt.Error = "截图不可用"
			return nil
		}
		cp.Receipt.Shot = shot
		return nil
	case "back":
		for _, c := range cp.Receipt.Items {
			if c.Label == "返回" && c.Tap && !c.Disabled {
				if err := phone.GoalTap(ctx, c); err != nil {
					return err
				}
				cp.Receipt.Applied = true
				if err := wait(ctx, 180*time.Millisecond); err != nil {
					return err
				}
				return readGoal(ctx, session, phone, cp, tag, false)
			}
		}
	case "type", "tap":
		for i, c := range prev.Items {
			if c.ID != cmd.ID {
				continue
			}
			if i >= len(cp.Receipt.Items) {
				break
			}
			current := cp.Receipt.Items[i]
			current.ID = c.ID
			if c != current || c.Disabled {
				break
			}
			if cmd.Op == "type" {
				if !canType(cp, c, cmd.Value, tag) {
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
				if err := phone.GoalTap(ctx, c); err != nil {
					return err
				}
			}
			cp.Receipt.Applied = true
			if err := wait(ctx, 180*time.Millisecond); err != nil {
				return err
			}
			if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
				return err
			}
			if cmd.Op == "type" && !containsValue(cp.Receipt.Items, cmd.Value) {
				cp.Receipt.Error = "未能核对写入值"
			}
			return nil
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
	if !goalValue.MatchString(value) || !strings.HasPrefix(value, tag+"-") || containsValue(cp.Receipt.Items, value) {
		return false
	}
	if c.Kind != "input" && c.Kind != "custom" {
		return false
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
	if !commitGoal.MatchString(c.Label) {
		return true
	}
	if c.Label != "保存" && c.Label != "Save" {
		return false
	}
	if len(cp.Inputs) == 0 {
		return false
	}
	var seen []string
	for _, n := range cp.Receipt.Items {
		if strings.HasPrefix(n.Label, tag+"-") {
			seen = append(seen, n.Label)
		}
	}
	key := strings.Join(seen, "|")
	if key == "" || key == cp.LastSave {
		return false
	}
	cp.LastSave = key
	return true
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
	cp.Receipt.Applied = false
	cp.Receipt.Error = "已重新读取，原操作未核实"
	if cmd.Op == "type" {
		if !containsValue(cp.Receipt.Items, cmd.Value) {
			return errors.New("原输入未核实")
		}
		cp.Receipt.Error = "已读回本轮输入，原动作回执缺失"
	}
	if cmd.Op == "tap" {
		if cp.LastSave != "" {
			if !containsValue(cp.Receipt.Items, cp.LastSave) {
				return errors.New("提交结果未核实")
			}
		}
	}
	cp.Pending = nil
	return nil
}
