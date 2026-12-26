package runner

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"huahuo.dev/harness/runner/protocol"
)

// A grant comes from the local operator, never from model output or an app
// label. A different assignment (even on the same phone) has no authority.
type goalGrant struct {
	RunID            string
	HardwareHash     string
	AppID            string
	ExpiresAt        int64
	Camera           bool
	Microphone       bool
	FixtureSHA256    string
	FixtureTag       string
	FixtureRoot      string
	PermissionKind   string
	PermissionChoice string
	Recording        bool
	sourceDir        string
}

func localGrant(a protocol.Assignment) goalGrant {
	var g goalGrant
	if json.Unmarshal([]byte(os.Getenv("HARNESS_GOAL_MEDIA_GRANT")), &g) != nil ||
		g.RunID == "" || g.RunID != a.Job.RunID || g.HardwareHash != a.HardwareHash ||
		g.AppID != a.Job.AppID || g.ExpiresAt <= time.Now().UnixMilli() || g.ExpiresAt > time.Now().Add(10*time.Minute).UnixMilli() {
		return goalGrant{}
	}
	return g
}

// Bounded audio is only advertised by an adapter which can stop locally.
type goalMediaPhone interface {
	GoalAudio(context.Context, protocol.GoalControl) (string, error)
	GoalFixture(string)
}

type mediaState struct {
	UsedCamera      bool `json:"usedCamera,omitempty"`
	CompoundOpened  bool `json:"chatOpened,omitempty"`
	IdentityOpened  bool `json:"profileOpened,omitempty"`
	FixtureInserted bool `json:"fixtureInserted,omitempty"`
	PermissionUsed  bool `json:"permissionUsed,omitempty"`
	UsedAudio       bool `json:"usedAudio,omitempty"`
	StartedCamera   bool `json:"startedCamera,omitempty"`
	StartedPicker   bool `json:"startedPicker,omitempty"`
	Selected        bool `json:"selected,omitempty"`
	InsertAllowed   bool `json:"insertAllowed,omitempty"`
	Private         bool `json:"private,omitempty"`
}

var sessionControls = regexp.MustCompile("(?i)^(快门|使用照片|拍摄|语音输入|点击语音转文字|听写|开始听写|结束听写|开始录音|停止录音|结束录音|录音|dictate|start recording|stop recording)$")
var mutatingControl = regexp.MustCompile("(?i)^(撤销|重做|撤回|替换|粘贴|剪切|保存|undo|redo|paste|cut|save)$")

func blockedGoalLabel(c protocol.GoalControl) bool {
	switch c.Role {
	case "dismiss":
		if c.Label == "取消拍照" {
			return false
		}
	case "camera", "shutter", "dictate", "record", "recordMenu", "acceptPhoto":
		// The platform adapter assigns these roles to native controls. The
		// local grant and current session are still checked by constrain.
		return false
	}
	if c.Role == "" && (c.Label == "导入" || c.Label == "Import" || c.Label == "粘贴" || c.Label == "Paste") {
		return true
	}
	return restrictedGoal.MatchString(c.Label) || sessionControls.MatchString(c.Label)
}

func (cp *GoalCheckpoint) recoverMediaIntent() bool {
	if cp.Pending == nil || cp.Pending.Op != "tap" {
		return false
	}
	for _, c := range cp.Receipt.Items {
		if c.ID != cp.Pending.ID {
			continue
		}
		switch c.Role {
		case "dictate", "record":
			cp.Media.UsedAudio = true
			cp.Media.Private = true
			return true
		case "shutter":
			cp.Media.UsedCamera = true
		case "acceptPhoto", "acceptFixture":
			cp.Media.Private = true
			cp.Media.InsertAllowed = false
		}
	}
	return false
}

func (cp *GoalCheckpoint) writable(items []protocol.GoalControl) bool {
	field := false
	for _, c := range items {
		if c.Label == "已隐藏" {
			return false
		}
		if c.Kind == "input" || c.Kind == "custom" {
			if c.Label != "" && !slices.Contains(cp.Inputs, c.Label) {
				return false
			}
			field = true
		}
	}
	return field
}

func rolePresent(items []protocol.GoalControl, role string) bool {
	return slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return c.Role == role })
}
func (cp *GoalCheckpoint) constrain(items []protocol.GoalControl) {
	grant := cp.grant
	valid := grant.ExpiresAt > time.Now().UnixMilli()
	writable := cp.writable(items)
	hidden := containsValue(items, "已隐藏")
	localPanel := rolePresent(items, "dismiss")
	protected := cp.Receipt.Protected != "" || cp.Media.Private
	for i := range items {
		c := &items[i]
		if cp.Media.Private && (c.Kind == "input" || c.Kind == "custom" || c.Kind == "Other" || c.Kind == "StaticText" && c.Role != "dismiss") {
			c.Label = "已隐藏"
			c.Disabled = true
			c.Tap = false
		}
		if protected && (localPanel && c.Role != "dismiss" || c.Kind == "Button" && c.Role == "" && c.Label != "返回" && c.Label != "Back") {
			c.Tap = false
		}
		if hidden && (mutatingControl.MatchString(c.Label) || c.Kind == "input" || c.Kind == "custom") {
			c.Tap = false
			c.Disabled = true
		}
		switch c.Role {
		case "compound":
			c.Tap = c.Tap && !cp.Media.Private && !cp.Media.StartedCamera && !cp.Media.StartedPicker
		case "identity":
			c.Tap = c.Tap && !cp.Media.Private && !cp.Media.IdentityOpened
		case "picker":
			c.Tap = c.Tap && !cp.Media.Private
		case "camera":
			c.Tap = c.Tap && valid && grant.Camera && cp.Media.StartedPicker && !cp.Media.UsedCamera
		case "shutter":
			c.Tap = c.Tap && valid && grant.Camera && cp.Media.StartedCamera && !cp.Media.UsedCamera
		case "acceptPhoto":
			c.Tap = c.Tap && valid && grant.Camera && cp.Media.UsedCamera && cp.Media.StartedCamera && cp.Media.InsertAllowed
		case "fixture":
			// A pre-existing selection may belong to someone else.
			selectionEmpty := !slices.ContainsFunc(items, func(v protocol.GoalControl) bool { return v.Role == "acceptFixture" && !v.Disabled })
			c.Tap = c.Tap && selectionEmpty && valid && cp.Media.StartedPicker && (grant.FixtureSHA256 != "" || grant.FixtureTag != "") && !cp.Media.Selected
		case "acceptFixture":
			c.Tap = c.Tap && valid && cp.Media.Selected && cp.Media.StartedPicker && cp.Media.InsertAllowed
		case "recordMenu":
			c.Tap = c.Tap && valid && grant.Recording && grant.sourceDir != "" && !cp.Media.UsedAudio
		case "record":
			c.Tap = c.Tap && valid && grant.Recording && grant.sourceDir != "" && !cp.Media.UsedAudio && c.Label == "外录"
		case "dictate":
			c.Tap = c.Tap && valid && grant.Microphone && !grant.Recording && !cp.Media.UsedAudio && writable
		}
		// Once media has returned to an editor, never save or transmit it.
		if cp.Media.FixtureInserted && c.Role == "" && (c.Label == "保存" || c.Label == "Save") {
			c.Tap = c.Tap && cp.Receipt.FixtureVisible && cp.fixtureOwned()
		}
		if cp.Media.Private && commitGoal.MatchString(c.Label) && c.Role == "" {
			c.Tap = false
		}
	}
}

func (cp *GoalCheckpoint) beforeMedia(c protocol.GoalControl) {
	m := &cp.Media
	switch c.Role {
	case "compound":
		if !m.CompoundOpened {
			cp.privateOrigin = originSignature(cp.Receipt.Items)
		}
		m.CompoundOpened = true
	case "identity":
		m.IdentityOpened = true
	case "picker":
		m.StartedPicker = true
		m.InsertAllowed = cp.writable(cp.Receipt.Items)
	case "camera":
		m.StartedCamera = true
	case "shutter":
		m.UsedCamera = true
	case "acceptPhoto", "acceptFixture":
		m.Private = true
		m.FixtureInserted = c.Role == "acceptFixture" && m.Selected && m.InsertAllowed && cp.grant.FixtureTag != "" && cp.fixtureOwned()
	case "dictate", "record":
		m.Private = true
		m.UsedAudio = true
	}
}

func (cp *GoalCheckpoint) afterMedia(c protocol.GoalControl) {
	m, r := &cp.Media, &cp.Receipt
	camera := rolePresent(r.Items, "shutter") || rolePresent(r.Items, "acceptPhoto")
	picker := rolePresent(r.Items, "camera") || rolePresent(r.Items, "fixture") || rolePresent(r.Items, "acceptFixture")
	switch c.Role {
	case "shutter":
		if rolePresent(r.Items, "acceptPhoto") {
			r.Event = "shutterReview"
		}
	case "acceptPhoto":
		if !camera && !picker {
			r.Event = "cameraReturned"
		}
	case "fixture":
		if slices.ContainsFunc(r.Items, func(i protocol.GoalControl) bool { return i.Role == "acceptFixture" && !i.Disabled }) {
			m.Selected = true
			// Re-enable only the native control observed to change from
			// disabled to enabled. The adapter must verify selection again.
			for i, n := range r.Items {
				if n.Role == "acceptFixture" && !n.Disabled && n.Kind == "Button" {
					r.Items[i].Tap = true
				}
			}
			r.Event = "fixtureSelected"
		}
	case "acceptFixture":
		if !picker && !camera {
			r.Event = "pickerReturned"
		}
	}
	if !camera && c.Role != "camera" {
		m.StartedCamera = false
	}
	if !camera && !picker && c.Role != "picker" && c.Role != "camera" {
		m.StartedPicker = false
		m.InsertAllowed = false
		m.Selected = false
	}
	cp.constrain(r.Items)
}

func (cp *GoalCheckpoint) sensitive() bool {
	if cp.Receipt.Protected != "" || cp.Media.CompoundOpened || cp.Media.IdentityOpened || cp.Media.Private || cp.Media.FixtureInserted || cp.Media.StartedCamera || cp.Media.StartedPicker {
		return true
	}
	for _, c := range cp.Receipt.Items {
		if c.Label == "已隐藏" || c.Hint == "已隐藏" || c.Label == "验证码" ||
			slices.Contains([]string{"shutter", "acceptPhoto", "camera", "fixture", "acceptFixture"}, c.Role) {
			return true
		}
	}
	return false
}

// A local exit must also name a visible heading or a structural panel.
// Do not infer safety from a prefix such as "关闭账号".
func localDismiss(items []protocol.GoalControl, c protocol.GoalControl) bool {
	if !c.Tap || c.Disabled || restrictedGoal.MatchString(c.Label) || commitGoal.MatchString(c.Label) {
		return false
	}
	if c.Label == "纱罩" && c.Bounds[0] == 0 && c.Bounds[1] == 0 && c.Bounds[2] > 200 && c.Bounds[3] > 100 {
		return slices.ContainsFunc(items, func(other protocol.GoalControl) bool { return other.Bounds[1] >= c.Bounds[3] && other.Tap })
	}
	switch c.Label {
	case "返回工具栏", "收起键盘", "关闭", "取消", "Close", "Dismiss", "Cancel", "Hide keyboard":
		return true
	}
	suffix, match := strings.CutPrefix(c.Label, "关闭")
	if !match || strings.TrimSpace(suffix) == "" {
		return false
	}
	normalize := func(v string) string { return strings.Join(strings.Fields(v), "") }
	return slices.ContainsFunc(items, func(other protocol.GoalControl) bool {
		return other.Kind == "StaticText" && strings.Contains(normalize(other.Label), normalize(suffix)) &&
			other.Bounds[1] < c.Bounds[3] && other.Bounds[3] > c.Bounds[1]
	})
}

// Record equality only. Neither the original values nor their digest belong
// in a journal, in the model prompt, or in a screenshot.
func (cp *GoalCheckpoint) checkProtectedFields(raw []protocol.GoalControl) {
	cp.Receipt.Protected = ""
	var fields [][3]string
	hidden := false
	for i, c := range raw {
		if c.Kind != "input" && c.Kind != "custom" {
			continue
		}
		if cp.Receipt.Items[i].Label == "已隐藏" {
			hidden = true
		}
		fields = append(fields, [3]string{c.Kind, c.Hint, c.Label})
	}
	if len(fields) == 0 {
		return
	}
	data, _ := json.Marshal(fields)
	sum := sha256.Sum256(data)
	if cp.protectedFields == ([32]byte{}) {
		if !hidden {
			return
		}
		cp.protectedFields = sum
		cp.Receipt.Protected = "initial"
	} else if cp.protectedFields == sum {
		cp.Receipt.Protected = "unchanged"
	} else {
		cp.Receipt.Protected = "different"
	}
}

func awaitRole(role string) string {
	switch role {
	case "camera":
		return "shutter"
	case "shutter":
		return "acceptPhoto"
	}
	return ""
}

// Compare only visible, distinct, non-editable list rows locally. A digest
// proves equality of this visible subset, never identity of an entire list.
func (cp *GoalCheckpoint) compareRows(items []protocol.GoalControl) {
	cp.Receipt.Rows = ""
	if !rolePresent(items, "dismiss") && !cp.Media.Private {
		var rows []string
		for _, c := range items {
			if c.Kind == "input" || c.Kind == "custom" {
				return
			}
			if c.Kind == "Other" && c.Tap && strings.Contains(c.Label, "\n") && c.Bounds[3]-c.Bounds[1] >= 50 {
				if slices.Contains(rows, c.Label) {
					return
				}
				rows = append(rows, c.Label)
			}
		}
		if len(rows) < 2 {
			return
		}
		data, _ := json.Marshal(rows)
		sum := sha256.Sum256(data)
		if cp.rowBaseline == ([32]byte{}) {
			cp.rowBaseline = sum
			cp.Receipt.Rows = "initial"
		} else if cp.rowBaseline == sum {
			cp.Receipt.Rows = "unchanged"
		} else {
			cp.Receipt.Rows = "different"
		}
	}
}

// Reject unrelated or mixed drafts. Only a confirmed single synthetic image
// attached to a draft containing this run's values can be saved.
func (cp *GoalCheckpoint) fixtureOwned() bool {
	found := false
	for _, c := range cp.Receipt.Items {
		if c.Kind != "input" && c.Kind != "custom" {
			continue
		}
		if c.Label == "" {
			continue
		}
		if !slices.Contains(cp.Inputs, c.Label) {
			return false
		}
		found = true
	}
	return found
}

func (cp *GoalCheckpoint) checkFixture(ctx context.Context, phone goalPhone) {
	cp.Receipt.FixtureVisible = false
	if !cp.Media.FixtureInserted || cp.grant.FixtureTag == "" || cp.grant.ExpiresAt <= time.Now().UnixMilli() {
		return
	}
	if rolePresent(cp.Receipt.Items, "fixture") || rolePresent(cp.Receipt.Items, "acceptFixture") || rolePresent(cp.Receipt.Items, "shutter") {
		return
	}
	adapter, ok := phone.(interface{ GoalImage(context.Context) bool })
	if !ok || !adapter.GoalImage(ctx) {
		return
	}
	cp.Receipt.FixtureVisible = true
	if cp.fixtureOwned() || cp.LastSave != "" {
		cp.Media.Private = false
	}
}

// After a gesture with a private secondary action, expose only the
// navigation strip anchored by a native back or dismiss control.
func privateNavigation(items []protocol.GoalControl) []protocol.GoalControl {
	var header *protocol.GoalControl
	for i, c := range items {
		if !c.Tap || c.Disabled || c.Bounds[1] > 140 || (c.Label != "返回" && c.Label != "Back" && !localDismiss(items, c)) {
			continue
		}
		if header != nil {
			return nil
		}
		header = &items[i]
	}
	if header == nil {
		return nil
	}
	var safe []protocol.GoalControl
	for _, c := range items {
		if c.Bounds[1] >= header.Bounds[3] || c.Bounds[3] <= header.Bounds[1] ||
			c.Bounds[3]-c.Bounds[1] > 80 || utf8.RuneCountInString(c.Label) > 16 ||
			c.Kind != "StaticText" && c.Kind != "Other" && c.Kind != "Button" {
			continue
		}
		if c.Kind == "Other" || commitGoal.MatchString(c.Label) {
			c.Tap = false
		}
		safe = append(safe, c)
	}
	return safe
}

// Verify a return locally using the whole public navigation surface and
// the original private entry. Do not persist a hash or any private label.
func originSignature(items []protocol.GoalControl) [32]byte {
	var keys []string
	var entry bool
	for _, c := range items {
		if c.Kind == "input" || c.Kind == "custom" || c.Role == "dismiss" {
			return [32]byte{}
		}
		if !c.Tap || c.Disabled || c.Label == "" || c.Label == "已隐藏" || c.IconHint {
			continue
		}
		entry = entry || c.Role == "compound"
		keys = append(keys, c.Kind+"|"+c.Role+"|"+c.Label)
	}
	if !entry || len(keys) < 3 {
		return [32]byte{}
	}
	slices.Sort(keys)
	return sha256.Sum256([]byte(strings.Join(keys, "\n")))
}

func (cp *GoalCheckpoint) returnedFromPrivate(raw []protocol.GoalControl, tag string) bool {
	if cp.privateOrigin == ([32]byte{}) || cp.Media.Private || cp.Media.StartedPicker || cp.Media.StartedCamera {
		return false
	}
	return originSignature(publicGoal(raw, tag, cp.Receipt.Frame)) == cp.privateOrigin
}
