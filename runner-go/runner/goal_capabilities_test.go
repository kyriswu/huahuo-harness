package runner

import (
	"context"
	"encoding/json"
	"huahuo.dev/harness/runner/protocol"
	"strings"
	"testing"
	"time"
)

func TestGoalGrantIsEphemeralAndBoundToRunDeviceApp(t *testing.T) {
	a := protocol.Assignment{HardwareHash: "device", Job: protocol.Job{RunID: "run", AppID: "app"}}
	grant := goalGrant{Camera: true, HardwareHash: "device", RunID: "run", AppID: "app", ExpiresAt: time.Now().Add(time.Minute).UnixMilli()}
	b, _ := json.Marshal(grant)
	t.Setenv("HARNESS_GOAL_MEDIA_GRANT", string(b))
	if !localGrant(a).Camera {
		t.Fatal("missing grant")
	}
	for _, field := range []string{"device", "app", "run", "time"} {
		g := grant
		switch field {
		case "device":
			g.HardwareHash = "other"
		case "app":
			g.AppID = "other"
		case "run":
			g.RunID = "other"
		case "time":
			g.ExpiresAt = 1
		}
		b, _ = json.Marshal(g)
		t.Setenv("HARNESS_GOAL_MEDIA_GRANT", string(b))
		if localGrant(a).Camera {
			t.Fatal(field)
		}
	}
}

func TestPrivateReturnRequiresTheOriginalPublicSurface(t *testing.T) {
	items := []protocol.GoalControl{
		{Kind: "Button", Label: "A", Tap: true},
		{Kind: "Button", Label: "B", Tap: true},
		{Kind: "Button", Label: "C", Role: "compound", Tap: true},
	}
	cp := GoalCheckpoint{Receipt: protocol.GoalObservation{Items: items}}
	cp.beforeMedia(items[2])
	if !cp.returnedFromPrivate(items, "QA12345678") || cp.returnedFromPrivate(items[:2], "QA12345678") {
		t.Fatal("return verification")
	}
	if cp.returnedFromPrivate(append(items, protocol.GoalControl{Kind: "input"}), "QA12345678") {
		t.Fatal("private fields must not be released")
	}
	cp.privateOrigin = [32]byte{}
	if cp.returnedFromPrivate(items, "QA12345678") {
		t.Fatal("missing baseline")
	}
}

func TestGoalProtectedDraftSupportsLocalDismissAndCameraWithoutInserting(t *testing.T) {
	cp := GoalCheckpoint{grant: goalGrant{Camera: true, Microphone: true, ExpiresAt: time.Now().Add(time.Minute).UnixMilli()}}
	raw := []protocol.GoalControl{{Kind: "custom", Hint: "内容", Label: "原文"}, {Kind: "Button", Role: "dictate", Label: "语音输入", Tap: true}, {Kind: "StaticText", Role: "picker", Label: "添加照片", Tap: true}, {Kind: "Button", Label: "撤销", Tap: true}}
	load := func() {
		cp.Receipt.Items = publicGoal(raw, "QA12345678", 1)
		cp.checkProtectedFields(raw)
		cp.constrain(cp.Receipt.Items)
	}
	load()
	first := cp.Receipt.Items
	if first[1].Tap || !first[2].Tap || first[3].Tap || !cp.sensitive() {
		t.Fatal(first)
	}
	cp.beforeMedia(first[2])
	cp.beforeMedia(protocol.GoalControl{Role: "camera"})
	cp.beforeMedia(protocol.GoalControl{Role: "shutter"})
	review := []protocol.GoalControl{{Role: "acceptPhoto", Label: "使用照片", Tap: true}, {Role: "dismiss", Label: "重拍", Tap: true}}
	cp.Receipt = protocol.GoalObservation{Items: review}
	cp.afterMedia(protocol.GoalControl{Role: "shutter"})
	if cp.Receipt.Event != "shutterReview" || review[0].Tap || !review[1].Tap {
		t.Fatal(cp.Receipt)
	}
	load()
	if cp.Receipt.Protected != "unchanged" {
		t.Fatal(cp.Receipt.Protected)
	}
	b, _ := json.Marshal(cp)
	if strings.Contains(string(b), "原文") {
		t.Fatal("leaked draft")
	}
	raw[0].Label = "不同内容"
	load()
	if cp.Receipt.Protected != "different" {
		t.Fatal(cp.Receipt.Protected)
	}
}

func TestGoalScopedExitRequiresSupportingHeading(t *testing.T) {
	close := protocol.GoalControl{Label: "关闭 混音", Tap: true, Kind: "StaticText", Bounds: [4]int{1, 22, 10, 50}}
	title := protocol.GoalControl{Label: "混音", Kind: "StaticText", Bounds: [4]int{20, 27, 90, 48}}
	if !localDismiss([]protocol.GoalControl{title}, close) || localDismiss(nil, close) {
		t.Fatal("incorrect panel")
	}
	close.Label = "关闭账号"
	title.Label = "账号"
	if localDismiss([]protocol.GoalControl{title}, close) {
		t.Fatal("unsafe exit")
	}
}

func TestGoalMediaNeverLeaksMixedFieldsOrRearmsLostCapture(t *testing.T) {
	tag := "QA12345678"
	fields := publicGoal([]protocol.GoalControl{
		{Kind: "custom", Label: tag + "-test\n原始转写"},
		{Kind: "StaticText", Label: tag + "-test 附加内容"},
		{Kind: "Button", Label: "使用照片", Tap: true},
		{Kind: "Button", Label: "语音输入", Tap: true},
		{Kind: "Button", Label: "快门", Tap: true, Role: "shutter"},
	}, tag, 1)
	if fields[0].Label != "已隐藏" || fields[1].Label != "已隐藏" || fields[2].Tap || fields[3].Tap {
		t.Fatal(fields)
	}
	cp := GoalCheckpoint{Pending: &protocol.GoalAction{Op: "tap", ID: fields[4].ID}, Receipt: protocol.GoalObservation{Items: fields}}
	if cp.recoverMediaIntent() || !cp.Media.UsedCamera {
		t.Fatal("capture replay")
	}
	cp.Receipt.Items[4].Role = "record"
	if !cp.recoverMediaIntent() || !cp.Media.Private {
		t.Fatal("lost active recording")
	}
}

func TestGoalListComparisonNeverSendsRows(t *testing.T) {
	cp := GoalCheckpoint{}
	first := []protocol.GoalControl{
		{Kind: "Other", Tap: true, Label: "正文甲\n内容", Bounds: [4]int{0, 0, 340, 80}},
		{Kind: "Other", Tap: true, Label: "正文乙\n内容", Bounds: [4]int{0, 80, 340, 160}},
	}
	cp.compareRows(first)
	if cp.Receipt.Rows != "initial" {
		t.Fatal("no baseline")
	}
	cp.compareRows(first)
	if cp.Receipt.Rows != "unchanged" {
		t.Fatal("identical list")
	}
	cp.compareRows([]protocol.GoalControl{first[1], first[0]})
	if cp.Receipt.Rows != "different" {
		t.Fatal("reordered list")
	}
	cp.compareRows(first[:1])
	if cp.Receipt.Rows != "" {
		t.Fatal("insufficient rows")
	}
	b, _ := json.Marshal(cp)
	if strings.Contains(string(b), "正文甲") {
		t.Fatal("private content leaked")
	}
}

type permissionProbe struct {
	goalPhone
	title   string
	buttons []string
	clicked string
}

func (p *permissionProbe) GoalApp() string { return "app" }
func (p *permissionProbe) PermissionDialog(context.Context, string) (string, []string, error) {
	return p.title, p.buttons, nil
}
func (p *permissionProbe) ChoosePermission(_ context.Context, app, title, label string) error {
	p.clicked = label
	return nil
}

func TestGoalPermissionScopeAndSingleUse(t *testing.T) {
	cp := GoalCheckpoint{grant: goalGrant{Camera: true, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(), PermissionKind: "camera", PermissionChoice: "allowOnce"}}
	p := &permissionProbe{title: "需要相机访问", buttons: []string{"始终允许", "仅此一次", "不允许"}}
	target := protocol.GoalControl{Role: "camera"}
	if ok, _ := cp.resolvePermission(t.Context(), p, protocol.GoalControl{Role: "picker"}); ok || p.clicked != "" {
		t.Fatal("wrong trigger")
	}
	p.title = "需要麦克风访问"
	if ok, _ := cp.resolvePermission(t.Context(), p, target); ok || p.clicked != "" {
		t.Fatal("wrong permission")
	}
	p.title = "需要相机访问"
	if ok, err := cp.resolvePermission(t.Context(), p, target); !ok || err != nil || p.clicked != "仅此一次" {
		t.Fatal(ok, err)
	}
	p.clicked = ""
	if ok, _ := cp.resolvePermission(t.Context(), p, target); ok || p.clicked != "" {
		t.Fatal("duplicate grant")
	}
}

func TestGoalFixtureSaveRequiresOnlyOwnedSyntheticMedia(t *testing.T) {
	tag := "QA12345678"
	field := protocol.GoalControl{Kind: "input", Label: tag + "-one"}
	cp := GoalCheckpoint{Inputs: []string{field.Label}, grant: goalGrant{FixtureTag: "QA12345679", ExpiresAt: time.Now().Add(time.Minute).UnixMilli()},
		Media: mediaState{FixtureInserted: true}, Receipt: protocol.GoalObservation{Items: []protocol.GoalControl{field}}}
	save := protocol.GoalControl{Label: "保存"}
	if canTap(&cp, save, tag) {
		t.Fatal("no image proof")
	}
	cp.Receipt.FixtureVisible = true
	cp.Receipt.Items = append(cp.Receipt.Items, protocol.GoalControl{Kind: "custom", Label: "unknown"})
	if canTap(&cp, save, tag) {
		t.Fatal("mixed contents")
	}
	cp.Receipt.Items = cp.Receipt.Items[:1]
	if !canTap(&cp, save, tag) {
		t.Fatal("valid fixture")
	}
}
