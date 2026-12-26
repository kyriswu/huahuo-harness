package ios

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"huahuo.dev/harness/runner/protocol"
	"image"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const goalStaticText = "type == 'XCUIElementTypeStaticText' AND visible == 1 AND enabled == 1 AND accessible == 1 AND hittable == 1"
const goalFields = "type IN {'XCUIElementTypeTextField','XCUIElementTypeTextView','XCUIElementTypeSearchField'} AND visible == 1 AND enabled == 1 AND hittable == 1"
const goalEditors = "type == 'XCUIElementTypeOther' AND visible == 1 AND enabled == 1 AND accessible == 1 AND hittable == 1"

var goalMarker = regexp.MustCompile(`^QA[a-f0-9]{8}-[a-zA-Z0-9-]{1,64}$`)

func (s *Session) GoalVersion(ctx context.Context) (string, error) {
	build, err := ReadInstalledBuild(ctx, s.device, s.appID)
	if err != nil || build == nil {
		return "", errors.New("无法核对已安装版本")
	}
	return build.Version + " (" + build.Build + ")", nil
}

func (s *Session) GoalFrame(ctx context.Context) ([]protocol.GoalControl, error) {
	return s.observeGoal(ctx, nil)
}

// During tap preflight only the intended target needs a native hit test.
// A mismatch must fall back to an ordinary, fully resolved observation.
func (s *Session) GoalPreflight(ctx context.Context, target protocol.GoalControl) ([]protocol.GoalControl, error) {
	return s.observeGoal(ctx, &target)
}
func (s *Session) observeGoal(ctx context.Context, target *protocol.GoalControl) ([]protocol.GoalControl, error) {
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return nil, ErrAppNotForeground
	}
	raw, err := s.HandoffSource(ctx)
	if err != nil {
		return nil, err
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return nil, ErrAppNotForeground
	}
	items, err := goalControls(raw, s.appID)
	if err != nil {
		return nil, err
	}
	if media, matched, err := s.goalMedia(ctx, raw, items); matched {
		return media, err
	}
	if s.goalSoundDir != "" && s.goalAudioBaseline == nil && !strings.Contains(raw, "录音时长") && !strings.Contains(raw, "外录") {
		if list, err := s.audioList(ctx); err == nil {
			s.goalAudioBaseline = list
		}
	}
	items = protectEditor(items)
	if len(items) < 100 && !slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return c.Kind == "custom" || c.Kind == "input" }) {
		if bounds, ok := s.goalScrollBounds(ctx); ok {
			items = append(items, protocol.GoalControl{Kind: "ScrollView", Label: "可滚动区域", Bounds: bounds, Scroll: true})
		}
	}
	if target != nil && target.Kind == "StaticText" && target.Role == "" && !strings.HasPrefix(target.Label, "QA") {
		for i, c := range items {
			if c.Kind == target.Kind && c.Label == target.Label && c.Bounds == target.Bounds && !c.Disabled {
				// GoalTap still resolves and checks the exact native reference.
				items[i].Tap = true
				return navigationControls(items), nil
			}
		}
	}
	if !slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return c.Kind == "StaticText" && c.Label != "已隐藏" }) {
		return s.goalReadback(ctx, raw, navigationControls(items)), nil
	}
	s.markHittable(ctx, items)
	return s.goalReadback(ctx, raw, navigationControls(items)), nil
}

// The observation and the final target check must use the same native facts.
func (s *Session) markHittable(ctx context.Context, items []protocol.GoalControl) {
	refs, err := s.FindAll(ctx, "-ios predicate string", goalStaticText)
	if err != nil {
		return
	}
	for _, ref := range refs {
		bounds, err := s.goalBounds(ctx, ref)
		if err != nil {
			continue
		}
		for i, item := range items {
			if item.Kind == "StaticText" && item.Label != "已隐藏" && !item.Disabled && item.Bounds == bounds {
				items[i].Tap = true
			}
		}
	}
}

// WDA can mark rendered Flutter text as invisible. Only corroborate exact
// test markers, and require the original element, window and hit point.
func (s *Session) goalReadback(ctx context.Context, raw string, items []protocol.GoalControl) []protocol.GoalControl {
	if !strings.Contains(raw, "QA") || len(items) >= 100 || !strings.Contains(raw, "XCUIElementTypeStaticText") || !slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return c.Label == "返回" || c.Label == "Back" }) {
		return items
	}
	const query = "type == 'XCUIElementTypeStaticText' AND enabled == 1 AND accessible == 1 AND hittable == 1 AND label BEGINSWITH 'QA'"
	refs, err := s.FindAll(ctx, "-ios predicate string", query)
	if err != nil {
		return items
	}
	for _, ref := range refs {
		label, err := s.Text(ctx, ref)
		if err != nil || !goalMarker.MatchString(label) {
			continue
		}
		if slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return c.Label == label }) {
			continue
		}
		visible, err := s.ConfirmElementVisibility(ctx, ref)
		if err != nil || !visible {
			continue
		}
		bounds, err := s.goalBounds(ctx, ref)
		if err == nil && len(items) < 100 {
			items = append(items, protocol.GoalControl{Kind: "StaticText", Label: label, Bounds: bounds})
		}
	}
	return items
}

func (s *Session) goalBounds(ctx context.Context, ref string) ([4]int, error) {
	g, err := documentGet[docGeometry](ctx, s, "/element/"+ref+"/rect")
	b := g.rect()
	return [4]int{b.Min.X, b.Min.Y, b.Max.X, b.Max.Y}, err
}

func goalControls(raw, app string) ([]protocol.GoalControl, error) {
	var root docElement
	if len(raw) > 2<<20 || xml.Unmarshal([]byte(raw), &root) != nil {
		return nil, errDocument
	}
	if root.XMLName.Local == "AppiumAUT" && len(root.Children) == 1 {
		root = root.Children[0]
	}
	if root.Type != "XCUIElementTypeApplication" || root.Bundle != app || root.PID <= 0 {
		return nil, errDocument
	}
	items := []protocol.GoalControl{}
	viewports := map[[4]int]int{}
	var walk func(*docElement, int, *docElement)
	walk = func(n *docElement, depth int, parent *docElement) {
		if depth > 64 || n.Bundle != "" && n.Bundle != app || len(items) >= 100 {
			return
		}
		kind := strings.TrimPrefix(n.Type, "XCUIElementType")
		if kind == "Keyboard" || kind == "SecureTextField" || kind == "Alert" || kind == "Key" {
			return
		}
		if kind == "Window" && depth == 1 && len(items) > 0 {
			return
		}
		label, hint := first(n.Label, n.Name, n.Value), ""
		b, ok := n.bounds()
		bounds := [4]int{b.Min.X, b.Min.Y, b.Max.X, b.Max.Y}
		// A Flutter scroll viewport is often a non-accessible layout node
		// marked invisible even when its separately exposed text is visible.
		if kind == "ScrollView" && ok && n.Enabled == "true" && (n.Visible == "true" || n.Accessible == "false") {
			viewports[bounds]++
		}
		// An invisible scroll container can have visible native children.
		// Restrict traversal to the actual viewport, never offscreen rows.
		if kind == "ScrollView" && n.Visible == "false" && ok && n.Enabled == "true" {
			for i := range n.Children {
				child := &n.Children[i]
				if rect, valid := child.bounds(); valid && rect.In(b) && child.Visible == "true" {
					walk(child, depth+1, n)
				}
			}
			return
		}
		if n.Visible == "false" && (kind != "Other" || n.Accessible != "false" || n.Enabled != "true") {
			return
		}
		iconHint := false
		if label == "" && kind == "Button" && ok && n.Accessible == "true" && n.Visible == "true" {
			label = buttonHint(parent, b)
			iconHint = label != ""
		}
		field := kind == "TextField" || kind == "TextView" || kind == "SearchField"
		if field {
			kind = "input"
			label = n.Value
			hint = first(n.Placeholder, n.Label, n.Name)
			if n.Placeholder != "" && label == n.Placeholder {
				label = ""
			}
		}
		tap := !iconHint && (kind == "Button" || kind == "Link" || kind == "Cell" || kind == "Switch" || kind == "Other" && n.Accessible == "true")
		// Keep the position of an unlabeled native button for observation.
		if label == "" && kind == "Button" && n.Accessible == "true" {
			label = "未命名控件"
			iconHint = true
			tap = false
		}
		if ok && n.Visible == "true" && (label != "" || field) && kind != "Application" && kind != "Window" && (n.Accessible == "true" || field || kind == "Button" || kind == "StaticText") {
			items = append(items, protocol.GoalControl{IconHint: iconHint, Label: label, Hint: hint, Selected: n.Selected == "true", Kind: kind, Tap: tap, Focus: field && n.Focused == "true", Disabled: n.Enabled != "true", Bounds: bounds})
		}
		for i := range n.Children {
			walk(&n.Children[i], depth+1, n)
		}
	}
	walk(&root, 0, nil)
	if len(items) == 0 {
		return nil, errDocument
	}
	return goalEditorsInView(items, viewports), nil
}

// A tooltip can live on an inaccessible wrapper around a single native
// button. Keep the inferred name for inspection only, never as a tap locator.
func buttonHint(parent *docElement, rect image.Rectangle) string {
	if parent == nil || parent.Type != "XCUIElementTypeOther" || parent.Accessible != "false" || parent.Enabled != "true" {
		return ""
	}
	// A native container sometimes publishes its tooltip as a sibling
	// of the button. Require exactly one sibling and identical rectangles.
	if len(parent.Children) == 2 {
		var hint *docElement
		for i := range parent.Children {
			child := &parent.Children[i]
			if child.Type == "XCUIElementTypeOther" && child.Accessible == "false" && len(child.Children) == 0 {
				hint = child
			}
		}
		if hint == nil || hint.Enabled != "true" {
			return ""
		}
		parent = hint
	} else if len(parent.Children) != 1 {
		return ""
	}
	if parent.Visible != "true" {
		return ""
	}
	b, ok := parent.bounds()
	if !ok || b != rect || b.Dx() > 120 || b.Dy() > 120 {
		return ""
	}
	text := strings.TrimSpace(first(parent.Label, parent.Name))
	if utf8.RuneCountInString(text) > 32 || strings.ContainsAny(text, "\r\n") {
		return ""
	}
	return text
}

// Flutter can expose the editor label and the text as separate accessibility
// branches. Match the exact scroll viewport and a single text run at its origin.
func goalEditorsInView(items []protocol.GoalControl, viewports map[[4]int]int) []protocol.GoalControl {
	consumed := map[int]bool{}
	for i, editor := range items {
		b := editor.Bounds
		if editor.Kind != "Other" || editor.Disabled || !editor.Tap || viewports[b] != 1 {
			continue
		}
		textIndex := -1
		for j, item := range items {
			if i == j {
				continue
			}
			r := item.Bounds
			if r[0] < b[0] || r[1] < b[1] || r[2] > b[2] || r[3] > b[3] {
				continue
			}
			if item.Kind == "Button" && r[1] > b[1] {
				continue
			}
			if item.Kind != "StaticText" || textIndex >= 0 || r[0] != b[0] || r[1] != b[1] {
				textIndex = -1
				break
			}
			textIndex = j
		}
		if textIndex < 0 || consumed[textIndex] {
			continue
		}
		text := items[textIndex].Label
		if strings.HasPrefix(text, "请输入") || strings.HasPrefix(text, "请填写") || strings.HasSuffix(text, "写下来……") {
			text = ""
		}
		items[i].Kind, items[i].Hint, items[i].Label, items[i].Tap = "custom", editor.Label, text, false
		consumed[textIndex] = true
	}
	out := items[:0]
	for i, item := range items {
		if !consumed[i] {
			out = append(out, item)
		}
	}
	return out
}

func (s *Session) GoalTap(ctx context.Context, c protocol.GoalControl) error {
	if !c.Tap || c.Disabled || c.IconHint {
		return errors.New("控件不可点击")
	}
	if c.Role == "compound" || c.Role == "identity" {
		return s.tapNavigation(ctx, c)
	}
	if c.Role == "recordMenu" {
		frame, err := s.recordingFrame(ctx)
		if err != nil {
			return err
		}
		target, ok := uniqueControl(frame, func(v string) bool {
			return v == "新建录音" || v == "新建录音\n录下现场(外录)或手机里的声音(内录)"
		})
		if !ok || target.Bounds != c.Bounds {
			return errGoalTarget
		}
		return s.recordTap(ctx, target)
	}
	if c.Role == "record" || c.Role == "dictate" {
		return errors.New("必须使用受控采集")
	}
	if c.Role == "camera" || c.Role == "shutter" || c.Role == "acceptPhoto" || c.Role == "fixture" || c.Role == "acceptFixture" || c.Label == "取消拍照" || c.Label == "重拍" {
		return s.goalMediaTap(ctx, c)
	}
	label := c.Label
	// A list card can combine the title, snippet and date into one native
	// label. Resolve the full label on-device, keeping the public view redacted.
	if strings.HasPrefix(label, "QA") {
		raw, err := s.HandoffSource(ctx)
		if err != nil {
			return err
		}
		items, err := goalControls(raw, s.appID)
		if err != nil {
			return err
		}
		var matches int
		for _, item := range items {
			if item.Kind == c.Kind && item.Bounds == c.Bounds && !item.Disabled && strings.Contains(strings.Join(strings.Fields(item.Label), " "), c.Label) {
				matches++
				label = item.Label
			}
		}
		if matches != 1 {
			return errors.New("记录位置或内容已变化")
		}
	}
	if c.Kind == "StaticText" && !isDismissLayer(c) && !strings.HasPrefix(label, "QA") {
		return s.tapLive(ctx, c, label)
	}
	refs, err := s.FindAll(ctx, "accessibility id", label)
	if err != nil || len(refs) != 1 {
		return errors.New("控件无法唯一定位")
	}
	ref := refs[0]
	if c.Kind == "StaticText" {
		hittable, err := s.FindAll(ctx, "-ios predicate string", goalStaticText)
		if err != nil || !slices.Contains(hittable, ref) {
			return errors.New("静态文字不可点击")
		}
	}
	if c.Kind == "Other" {
		hittable, err := s.FindAll(ctx, "-ios predicate string", goalEditors)
		if err != nil || !slices.Contains(hittable, ref) {
			return errors.New("控件不可点击")
		}
	}
	if err := s.confirmGoalTarget(ctx, ref, c); err != nil {
		return err
	}
	if isDismissLayer(c) {
		// A full-screen dismiss layer sits behind the dialog. A center
		// tap falls inside the dialog, so use the exposed margin instead.
		raw, err := s.HandoffSource(ctx)
		if err != nil {
			return err
		}
		items, err := goalControls(raw, s.appID)
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(items, func(n protocol.GoalControl) bool {
			return n.Bounds == c.Bounds && n.Kind == c.Kind && n.Label == c.Label && !n.Disabled
		}) {
			return errGoalTarget
		}
		x, y, ok := dismissPoint(c, items)
		if !ok {
			return errors.New("关闭区域无法核实")
		}
		if app, err := s.Foreground(ctx); err != nil || app != s.appID {
			return ErrAppNotForeground
		}
		_, err = s.command(ctx, "POST", "/wda/element/"+ref+"/tap", map[string]int{"x": x, "y": y})
		return err
	}
	if c.Kind == "Button" && c.Bounds[2]-c.Bounds[0] >= 6*(c.Bounds[3]-c.Bounds[1]) {
		return s.TapButton(ctx, ref)
	}
	return s.Tap(ctx, ref)
}

func (s *Session) confirmGoalTarget(ctx context.Context, ref string, c protocol.GoalControl) error {
	if alert, err := s.Alert(ctx); err != nil || alert != nil {
		return errors.New("弹窗遮挡或状态未知")
	}
	bounds, err := s.goalBounds(ctx, ref)
	if err != nil || bounds != c.Bounds {
		return errors.New("控件位置已变化")
	}
	return nil
}

func (s *Session) GoalShot(ctx context.Context) (string, error) { return s.Screenshot(ctx) }
func (s *Session) GoalLaunch(ctx context.Context) error         { return s.Launch(ctx) }
func (s *Session) GoalApp() string                              { return s.appID }

// The Runner has already checked the independently owned second field.
// Re-read both the exact native field and the foreground before clearing.
func (s *Session) GoalReplace(ctx context.Context, c protocol.GoalControl, value string) error {
	if c.Kind != "input" || c.Disabled || !goalMarker.MatchString(c.Label) || !goalMarker.MatchString(value) || value == c.Label {
		return errGoalTarget
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return ErrAppNotForeground
	}
	refs, err := s.FindAll(ctx, "-ios predicate string", goalFields+" AND value == '"+c.Label+"'")
	if err != nil || len(refs) != 1 {
		return errGoalTarget
	}
	ref := refs[0]
	if err := s.confirmGoalTarget(ctx, ref, c); err != nil {
		return err
	}
	current, err := documentGet[string](ctx, s, "/element/"+ref+"/attribute/value")
	if err != nil || current != c.Label {
		return errGoalTarget
	}
	if _, err := s.elementCommand(ctx, "POST", ref, "/clear", map[string]string{}); err != nil {
		return err
	}
	empty := c
	empty.Label = ""
	return s.GoalType(ctx, empty, value)
}

func (s *Session) GoalType(ctx context.Context, c protocol.GoalControl, value string) error {
	if c.Kind != "input" && c.Kind != "custom" || c.Label != "" || c.Disabled {
		return errors.New("只支持空输入框")
	}
	query := goalFields
	if c.Kind == "custom" {
		query = goalEditors
	}
	refs, err := s.FindAll(ctx, "-ios predicate string", query)
	if err != nil {
		return err
	}
	var ref string
	for _, id := range refs {
		bounds, err := s.goalBounds(ctx, id)
		if err != nil {
			return err
		}
		if bounds == c.Bounds {
			if ref != "" {
				return errors.New("输入框不唯一")
			}
			ref = id
		}
	}
	if ref == "" {
		return errors.New("未找到可输入的控件")
	}
	if err := s.confirmGoalTarget(ctx, ref, c); err != nil {
		return err
	}
	// WDA's /text falls back to the accessibility label for an empty field.
	// Check the actual value and the placeholder independently.
	response, err := s.elementCommand(ctx, "GET", ref, "/attribute/value", nil)
	if err != nil {
		return err
	}
	var current string
	if err := json.Unmarshal(response.Value, &current); err != nil {
		return err
	}
	if current != "" {
		placeholder, err := documentGet[string](ctx, s, "/element/"+ref+"/attribute/placeholderValue")
		if err != nil || current != placeholder || placeholder != c.Hint {
			return errors.New("输入框已有内容")
		}
	}
	if c.Kind == "custom" {
		raw, err := s.HandoffSource(ctx)
		if err != nil {
			return err
		}
		controls, err := goalControls(raw, s.appID)
		if err != nil {
			return err
		}
		matches := 0
		for _, item := range controls {
			if item.Kind == c.Kind && item.Bounds == c.Bounds && item.Label == "" && item.Hint == c.Hint {
				matches++
			}
		}
		if matches != 1 {
			return errors.New("未核实空白编辑区")
		}
	}
	if c.Kind == "input" && c.Bounds[2]-c.Bounds[0] >= 6*(c.Bounds[3]-c.Bounds[1]) {
		ref, err = s.focusUncoveredField(ctx, ref, c)
		if err != nil {
			return err
		}
	}
	return s.TypeText(ctx, ref, value)
}

func isDismissLayer(c protocol.GoalControl) bool {
	return c.Kind == "StaticText" && c.Bounds[0] == 0 && c.Bounds[1] == 0 && c.Bounds[2] > 200 && c.Bounds[3] > 300 &&
		(c.Label == "关闭" || c.Label == "纱罩" || c.Role == "dismiss" && slices.Contains([]string{"Close", "Dismiss", "Cancel", "取消"}, c.Label))
}

// Some modal accessibility containers cover the window, while all their
// actual actions form a small, centered group. Only ignore such a container
// when the rest of the visible tree is a fully bounded group of buttons.
func modalContainer(c protocol.GoalControl, items []protocol.GoalControl) int {
	w, h := c.Bounds[2], c.Bounds[3]
	wrapper, actions := -1, 0
	for i, n := range items {
		if n.Bounds == c.Bounds && n.Kind == c.Kind && n.Label == c.Label {
			continue
		}
		b := n.Bounds
		if n.Kind == "Other" && b[0] <= w/8 && b[1] <= h/8 && b[2] >= 7*w/8 && b[3] >= 7*h/8 && n.Label != "" {
			if wrapper >= 0 {
				return -1
			}
			wrapper = i
			continue
		}
		if n.Kind != "Button" || n.Label == "" || b[0] < 0 || b[2] > w || b[1] < h/3 || b[3] > 2*h/3 ||
			b[2]-b[0] > w*9/10 || b[3]-b[1] > h/6 {
			return -1
		}
		actions++
	}
	if actions < 2 {
		return -1
	}
	return wrapper
}

// Verify a free margin against all other visible semantic controls. Sheets
// and side drawers may both use a full-screen dismiss layer.
func dismissPoint(c protocol.GoalControl, items []protocol.GoalControl) (int, int, bool) {
	w, h := c.Bounds[2], c.Bounds[3]
	if w < 200 || h < 300 {
		return 0, 0, false
	}
	container := modalContainer(c, items)
	safe := func(x, y int) bool {
		count := 0
		for i, other := range items {
			if i == container || other.Bounds == c.Bounds && other.Label == c.Label && other.Kind == c.Kind {
				continue
			}
			count++
			b := other.Bounds
			if x >= b[0]-32 && x <= b[2]+32 && y >= b[1]-32 && y <= b[3]+32 {
				return false
			}
		}
		return count >= 2
	}
	points := [][2]int{{w * 7 / 8, h / 2}, {w / 2, h / 4}, {w / 8, h / 2}, {w / 2, h * 3 / 4}}
	if container >= 0 {
		points = [][2]int{{w / 2, h / 4}, {w / 2, 3 * h / 4}}
	}
	for _, p := range points {
		if safe(p[0], p[1]) {
			return p[0], p[1], true
		}
	}
	return 0, 0, false
}
