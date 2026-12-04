package android

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"

	"huahuo.dev/harness/runner/internal/visibility"
)

const (
	hierarchyLimit = 2 * 1024 * 1024
	imageLimit     = 8 * 1024 * 1024
)

var (
	ErrLocator        = errors.New("unsupported or ambiguous Android target")
	ErrUI             = errors.New("Android returned an invalid control hierarchy")
	ErrEmptyHierarchy = fmt.Errorf("%w: only window containers are visible", ErrUI)
	topActivity       = regexp.MustCompile(`(?m)^[ \t]*topResumedActivity[ \t]*[:=][ \t]*([^\r\n]+)`)
	oldActivity       = regexp.MustCompile(`(?m)^[ \t]*(?:mResumedActivity|ResumedActivity)[ \t]*[:=][ \t]*([^\r\n]+)`)
	activityApp       = regexp.MustCompile(`^ActivityRecord\{\S+\s+u\d+\s+([^/\s}]+)/[^\s}]+.*\}$`)
	component         = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.]*/[A-Za-z.][A-Za-z0-9_.$]*$`)
	boundsPattern     = regexp.MustCompile(`^\[(-?\d{1,6}),(-?\d{1,6})\]\[(-?\d{1,6}),(-?\d{1,6})\]$`)
	dualLabel         = regexp.MustCompile(`^new UiSelector\(\)\.text\("([^";\\]*)"\);new UiSelector\(\)\.description\("([^";\\]*)"\)$`)
	inputInstance     = regexp.MustCompile(`^new UiSelector\(\)\.className\("android\.widget\.EditText"\)\.enabled\(true\)\.focusable\(true\)\.instance\((\d{1,4})\)$`)
	focusedInput      = regexp.MustCompile(`^\(//android\.widget\.EditText\)\[([1-9][0-9]{0,4})\]\[@focused=(?:"true"|'true')\]$`)
)

const huaHuoAppID = "com.hangzhouchuda.huahuoai"

type Bounds struct {
	Left, Top, Right, Bottom int
}

func (b Bounds) rect() image.Rectangle {
	return image.Rectangle{Min: image.Pt(b.Left, b.Top), Max: image.Pt(b.Right, b.Bottom)}
}

type Node struct {
	helperRef    string
	PackageName  string
	ResourceID   string
	ClassName    string
	Description  string
	Text         string
	Bounds       Bounds
	Parent       int
	Enabled      bool
	Focusable    bool
	Focused      bool
	Checkable    bool
	Checked      bool
	Clickable    bool
	Password     bool
	Editable     bool
	selectedTab  bool // Enabled and explicitly selected in the accessibility tree.
	AvailableTab bool // Both enabled and explicitly unselected in the native accessibility tree.
	Scrollable   bool
	Visible      bool
}

type Locator struct {
	Using string
	Value string
}

func readForeground(output []byte) string {
	top := activityPackages(topActivity.FindAllSubmatch(output, -1))
	global := activityPackages(oldActivity.FindAllSubmatch(output, -1))
	if top == nil || global == nil {
		return ""
	}
	if len(top) == 1 {
		for app := range top {
			if len(global) == 0 || (len(global) == 1 && global[app]) {
				return app
			}
		}
		return ""
	}
	if len(global) == 1 {
		for app := range global {
			// Some Android builds list top-resumed activities for separate
			// tasks, including Launcher. Their global resumed activity says
			// which of those tasks actually has focus.
			if len(top) == 0 || top[app] {
				return app
			}
		}
	}
	return ""
}

func activityPackages(activities [][][]byte) map[string]bool {
	apps := make(map[string]bool)
	for _, activity := range activities {
		value := strings.TrimSpace(string(activity[1]))
		if value == "null" {
			continue
		}
		match := activityApp.FindStringSubmatch(value)
		if len(match) != 2 || !packagePattern.MatchString(match[1]) {
			return nil
		}
		apps[match[1]] = true
	}
	return apps
}

func validApp(appID string) bool { return len(appID) <= 180 && packagePattern.MatchString(appID) }

func (s *Session) foreground(ctx context.Context) (string, error) {
	output, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "activities")
	if err != nil {
		return "", err
	}
	app := readForeground(output)
	if app == "" {
		return "", ErrForeground
	}
	return app, nil
}

func (s *Session) Foreground(ctx context.Context) (string, error) {
	if err := s.Verify(ctx); err != nil {
		return "", err
	}
	app, err := s.foreground(ctx)
	if err != nil {
		return "", err
	}
	return app, s.Verify(ctx)
}

func (s *Session) checkForeground(ctx context.Context, appID string) error {
	app, err := s.foreground(ctx)
	if err != nil {
		return err
	}
	if app != appID {
		return ErrForeground
	}
	return nil
}

func (s *Session) Hierarchy(ctx context.Context, appID string) ([]Node, error) {
	if !validApp(appID) {
		return nil, ErrForeground
	}
	ctx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	if err := s.checkForeground(ctx, appID); err != nil {
		return nil, err
	}
	var output []byte
	var err error
	if s.extended != nil {
		var xmlText string
		err = s.readHelper(ctx, "GET", "/session/"+s.extended.id+"/source", nil, &xmlText)
		if errors.Is(err, ErrExtendedSessionLost) && ctx.Err() == nil {
			// A native dump needs the Android automation connection. Release
			// our helper first, then revalidate the device and foreground.
			cleanup, stop := context.WithTimeout(ctx, 5*time.Second)
			closeErr := s.CloseExtendedUI(cleanup)
			stop()
			if closeErr != nil {
				return nil, errors.Join(err, closeErr)
			}
			nodes, nativeErr := s.Hierarchy(ctx, appID)
			if nativeErr == nil {
				s.helperRecoveryNote = "辅助会话失效后，已用 Android 原生控件树重新读取界面。"
			}
			return nodes, nativeErr
		}
		output = []byte(xmlText)
	} else {
		dump := func() ([]byte, error) {
			return s.command(ctx, hierarchyLimit, 12*time.Second, "exec-out", "uiautomator", "dump", "--compressed", "/dev/stdout")
		}
		output, err = dump()
		// Retry this read once. Android can report a busy UiAutomation binder
		// as a killed shell command without returning any XML.
		if s.caseOwner != "" && ctx.Err() == nil && (errors.Is(err, ErrADB) || strings.TrimSpace(string(output)) == "Killed") {
			released, releaseErr := s.retireHelper(ctx, s.caseOwner, nil)
			if releaseErr == nil && !released {
				released, releaseErr = s.releaseIdleHelper(ctx)
			}
			if releaseErr != nil {
				return nil, releaseErr
			}
			if released {
				if err := s.checkForeground(ctx, appID); err != nil {
					return nil, err
				}
				if s.helperRecoveryNote == "" {
					s.helperRecoveryNote = "已释放本次用例残留的安卓测试助手，并在原步骤重新读取控件。"
				}
				output, err = dump()
			}
		}
	}
	if err != nil {
		return nil, err
	}
	nodes, err := parseHierarchy(output)
	if err != nil {
		return nil, err
	}
	if err := s.checkForeground(ctx, appID); err != nil {
		return nil, err
	}
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	return nodes, nil
}

func parseBounds(value string) (Bounds, bool) {
	match := boundsPattern.FindStringSubmatch(value)
	if match == nil {
		return Bounds{}, false
	}
	var coordinates [4]int
	for index, value := range match[1:] {
		coordinates[index], _ = strconv.Atoi(value)
	}
	b := Bounds{coordinates[0], coordinates[1], coordinates[2], coordinates[3]}
	return b, b.Right > b.Left && b.Bottom > b.Top
}

func parseHierarchy(output []byte) ([]Node, error) {
	output = bytes.TrimSpace(bytes.TrimPrefix(output, []byte{0xef, 0xbb, 0xbf}))
	for _, suffix := range []string{"UI hierarchy dumped to: /dev/stdout", "UI hierchary dumped to: /dev/stdout"} {
		output = bytes.TrimSpace(bytes.TrimSuffix(output, []byte(suffix)))
	}
	if len(output) == 0 || len(output) > hierarchyLimit {
		return nil, ErrUI
	}
	var nodes []Node
	var stack []int
	root := false
	decoder := xml.NewDecoder(bytes.NewReader(output))
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			if !root || len(stack) != 0 {
				return nil, ErrUI
			}
			return nodes, nil
		}
		if err != nil {
			return nil, ErrUI
		}
		switch tag := token.(type) {
		case xml.StartElement:
			if len(stack) >= 128 || len(nodes) >= 20_000 || tag.Name.Space != "" {
				return nil, ErrUI
			}
			if len(stack) == 0 {
				if root || tag.Name.Local != "hierarchy" {
					return nil, ErrUI
				}
				root = true
				stack = append(stack, -1)
				continue
			}
			// UiAutomator2 names each element after its Android class in /source.
			if tag.Name.Local != "node" && !strings.Contains(tag.Name.Local, ".") {
				return nil, ErrUI
			}
			node := Node{Parent: stack[len(stack)-1], Enabled: true, Visible: true}
			if node.Parent >= 0 {
				node.Visible = nodes[node.Parent].Visible
			}
			boundsValid, explicitlyEnabled, unselected := false, false, false
			for _, attribute := range tag.Attr {
				switch attribute.Name.Local {
				case "package":
					node.PackageName = attribute.Value
				case "resource-id":
					node.ResourceID = attribute.Value
				case "class":
					node.ClassName = attribute.Value
				case "content-desc":
					node.Description = attribute.Value
				case "text":
					node.Text = attribute.Value
				case "enabled":
					node.Enabled = attribute.Value == "true"
					explicitlyEnabled = node.Enabled
				case "focusable":
					node.Focusable = attribute.Value == "true"
				case "focused":
					node.Focused = attribute.Value == "true"
				case "password":
					node.Password = attribute.Value == "true"
				case "editable":
					node.Editable = attribute.Value == "true"
				case "selected":
					unselected = attribute.Value == "false"
					node.selectedTab = attribute.Value == "true"
				case "scrollable":
					node.Scrollable = attribute.Value == "true"
				case "checkable":
					node.Checkable = attribute.Value == "true"
				case "checked":
					node.Checked = attribute.Value == "true"
				case "clickable":
					node.Clickable = attribute.Value == "true"
				case "displayed", "visible-to-user":
					node.Visible = node.Visible && attribute.Value == "true"
				case "bounds":
					node.Bounds, boundsValid = parseBounds(attribute.Value)
				}
			}
			node.AvailableTab = explicitlyEnabled && unselected
			node.selectedTab = explicitlyEnabled && node.selectedTab
			// The dump supplies clipped display coordinates. Some hierarchies
			// retain children entirely outside their window.
			window := node.Bounds.rect()
			if len(stack) > 1 {
				window = nodes[stack[1]].Bounds.rect()
			}
			node.Visible = visibility.InWindow(node.Visible && boundsValid, node.Bounds.rect(), window)
			stack = append(stack, len(nodes))
			nodes = append(nodes, node)
		case xml.EndElement:
			if len(stack) == 0 {
				return nil, ErrUI
			}
			stack = stack[:len(stack)-1]
		case xml.CharData:
			if len(bytes.TrimSpace(tag)) > 0 {
				return nil, ErrUI
			}
		case xml.Directive:
			return nil, ErrUI
		}
	}
}

func exactDualLabel(selector string) string {
	labels := dualLabel.FindStringSubmatch(selector)
	if labels != nil && labels[1] == labels[2] {
		return labels[1]
	}
	return ""
}

// The Chinese planner emits this exact XPath for a unique text or content
// description. Keep other predicates on the extended interpreter.
func exactUniqueLabelXPath(locator Locator) string {
	if locator.Using != "xpath" {
		return ""
	}
	for _, quote := range []string{"'", `"`} {
		rest, _ := strings.CutPrefix(locator.Value, "//*[@text="+quote)
		label, _, ok := strings.Cut(rest, quote)
		if !ok || label == "" {
			continue
		}
		literal := quote + label + quote
		selector := "//*[@text=" + literal + " or @content-desc=" + literal + "]"
		if locator.Value == selector+"[count("+selector+")=1]" {
			return label
		}
	}
	return ""
}

func matchUniqueLabel(nodes []Node, appID, label string) ([]Node, error) {
	var match *Node
	for i := range nodes {
		node := &nodes[i]
		if !hasLabel(*node, label) {
			continue
		}
		// The XPath counts the whole observed tree before visibility/scope.
		if match != nil {
			return nil, nil
		}
		match = node
	}
	if match == nil || match.PackageName != appID || !match.Visible {
		return nil, nil
	}
	return []Node{*match}, nil
}

func focusedInputPosition(locator Locator) int {
	if locator.Using == "xpath" {
		if match := focusedInput.FindStringSubmatch(locator.Value); match != nil {
			position, _ := strconv.Atoi(match[1])
			return position
		}
	}
	return 0
}

func matchFocusedInput(nodes []Node, appID string, position int) ([]Node, error) {
	// The XPath applies the position before checking focus. Count other fields
	// in document order too, but require the selected field to be visible and
	// belong to the app under test before using it as proof.
	for _, node := range nodes {
		if node.ClassName == "android.widget.EditText" {
			position--
			if position == 0 {
				if node.PackageName == appID && node.Visible && node.Focused {
					return []Node{node}, nil
				}
				break
			}
		}
	}
	return nil, nil
}

func Match(nodes []Node, appID string, locator Locator) ([]Node, error) {
	matches, err := matchVisibleNodes(nodes, appID, locator)
	if err == nil && len(matches) == 0 && !hasAppContent(nodes, appID) {
		return nil, ErrEmptyHierarchy
	}
	return matches, err
}

func matchVisibleNodes(nodes []Node, appID string, locator Locator) ([]Node, error) {
	if !validApp(appID) || strings.TrimSpace(locator.Value) == "" || len(locator.Value) > 1000 {
		return nil, ErrLocator
	}
	if locator.Using == NativeTabLocator {
		if tab, ok := NativeNavigationTabs(nodes, appID)[locator.Value]; ok {
			return []Node{tab}, nil
		}
		return nil, nil
	}
	if position := focusedInputPosition(locator); position > 0 {
		return matchFocusedInput(nodes, appID, position)
	}
	if label := focusDescription(locator); label != "" {
		if node, ok := describedFocusNode(nodes, appID, label); ok && node.Focused {
			return []Node{node}, nil
		}
		return nil, nil
	}
	if label := exactUniqueLabelXPath(locator); label != "" {
		return matchUniqueLabel(nodes, appID, label)
	}
	var matches []Node
	var match func(Node) bool
	var instance int = -1
	var label string
	switch locator.Using {
	case "id":
		match = func(n Node) bool { return n.ResourceID == locator.Value || n.ResourceID == appID+":id/"+locator.Value }
	case "accessibility id":
		match = func(n Node) bool { return n.Description == locator.Value }
	case "class name":
		match = func(n Node) bool { return n.ClassName == locator.Value }
	case "-android uiautomator":
		if label = exactDualLabel(locator.Value); label != "" {
			match = func(n Node) bool { return hasLabel(n, label) }
		} else if field := inputInstance.FindStringSubmatch(locator.Value); field != nil {
			instance, _ = strconv.Atoi(field[1])
			match = func(n Node) bool { return n.ClassName == "android.widget.EditText" && n.Enabled && n.Focusable }
		}
	default:
	}
	if match == nil {
		return nil, ErrLocator
	}
	for _, node := range nodes {
		if node.PackageName == appID && node.Visible && match(node) {
			matches = append(matches, node)
		}
	}
	if instance >= 0 {
		if instance >= len(matches) {
			return nil, nil
		}
		return matches[instance : instance+1], nil
	}
	if len(matches) == 0 && appID == huaHuoAppID {
		prefix := map[string]string{"请输入手机号": "+86", "请输入验证码": "验证码"}[label]
		if prefix != "" {
			matches = loginField(nodes, appID, prefix)
		}
	}
	return matches, nil
}

// Android can return only the window containers of a visibly rendered page.
// Such a frame still proves a positive match, but cannot attest missing content.
func hasAppContent(nodes []Node, appID string) bool {
	for _, node := range nodes {
		if node.PackageName != appID || !node.Visible {
			continue
		}
		if node.Text != "" || node.Description != "" {
			return true
		}
		switch node.ClassName {
		case "android.view.ViewGroup", "android.widget.FrameLayout", "android.widget.LinearLayout", "android.widget.RelativeLayout",
			"android.webkit.WebView", "android.widget.ScrollView", "android.widget.HorizontalScrollView", "androidx.recyclerview.widget.RecyclerView":
			continue
		case "", "android.view.View":
			if node.ResourceID != "" && node.ResourceID != "android:id/content" {
				return true
			}
		default:
			return true
		}
	}
	return false
}

func hasLabel(node Node, label string) bool { return node.Text == label || node.Description == label }

func loginField(nodes []Node, appID, prefix string) []Node {
	var headings, landmarks []Node
	for _, node := range nodes {
		if !node.Visible || node.PackageName != appID || node.ClassName == "android.widget.EditText" {
			continue
		}
		if hasLabel(node, "验证码登录") {
			headings = append(headings, node)
		}
		if hasLabel(node, prefix) {
			landmarks = append(landmarks, node)
		}
	}
	if len(headings) != 1 || len(landmarks) != 1 {
		return nil
	}
	heading, landmark := headings[0], landmarks[0]
	if heading.Parent != landmark.Parent || heading.Bounds.Bottom > landmark.Bounds.Top {
		return nil
	}
	centerY := landmark.Bounds.Top + (landmark.Bounds.Bottom-landmark.Bounds.Top)/2
	var fields []Node
	for _, node := range nodes {
		if node.Visible && node.PackageName == appID && node.ClassName == "android.widget.EditText" && node.Parent == landmark.Parent &&
			node.Bounds.Left >= landmark.Bounds.Right && node.Bounds.Top <= centerY && centerY < node.Bounds.Bottom {
			fields = append(fields, node)
		}
	}
	return fields
}

func (s *Session) FindAll(ctx context.Context, appID string, locator Locator) ([]Node, error) {
	if NeedsExtendedUI(locator) {
		return s.extendedMatches(ctx, appID, locator)
	}
	nodes, err := s.Hierarchy(ctx, appID)
	if err != nil {
		return nil, err
	}
	return Match(nodes, appID, locator)
}

func (s *Session) Find(ctx context.Context, appID string, locator Locator) (Node, bool, error) {
	matches, err := s.FindAll(ctx, appID, locator)
	if err != nil {
		return Node{}, false, err
	}
	if len(matches) > 1 {
		return Node{}, false, ErrLocator
	}
	if len(matches) == 0 {
		return Node{}, false, nil
	}
	return matches[0], true, nil
}

func (s *Session) TapTarget(ctx context.Context, appID string, locator Locator) error {
	node, ok, err := s.Find(ctx, appID, locator)
	if err != nil {
		return err
	}
	if !ok || !node.Enabled {
		return ErrLocator
	}
	return s.Tap(ctx, appID, node.Bounds)
}

func (s *Session) Tap(ctx context.Context, appID string, bounds Bounds) error {
	b := bounds
	if !validApp(appID) || b.Left < 0 || b.Top < 0 || b.Right <= b.Left || b.Bottom <= b.Top || b.Right > 32768 || b.Bottom > 32768 {
		return ErrLocator
	}
	if err := s.Verify(ctx); err != nil {
		return err
	}
	if err := s.checkForeground(ctx, appID); err != nil {
		return err
	}
	if err := s.Verify(ctx); err != nil {
		return err
	}
	x, y := b.Left+(b.Right-b.Left)/2, b.Top+(b.Bottom-b.Top)/2
	_, err := s.command(ctx, smallLimit, commandTimeout, "shell", "input", "tap", strconv.Itoa(x), strconv.Itoa(y))
	return err
}

func (s *Session) Launch(ctx context.Context, appID string) error {
	_, err := s.LaunchWithState(ctx, appID)
	return err
}

func (s *Session) LaunchWithState(ctx context.Context, appID string) (string, error) {
	if !validApp(appID) {
		return "", ErrForeground
	}
	if err := s.Verify(ctx); err != nil {
		return "", err
	}
	resolved, err := s.command(ctx, smallLimit, commandTimeout, "shell", "cmd", "package", "resolve-activity", "--brief",
		"--user", "current", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", appID)
	if err != nil {
		return "", err
	}
	lines := strings.Split(strings.TrimSpace(string(resolved)), "\n")
	activity := strings.TrimSpace(lines[len(lines)-1])
	if !component.MatchString(activity) || !strings.HasPrefix(activity, appID+"/") {
		return "", errors.New("Android could not resolve an owned launcher activity")
	}
	if err := s.Verify(ctx); err != nil {
		return "", err
	}
	// ADB assembles remote shell arguments. A literal dollar in an inner class still needs quoting.
	if strings.Contains(activity, "$") {
		activity = "'" + activity + "'"
	}
	launched, err := s.command(ctx, smallLimit, 15*time.Second, "shell", "am", "start", "-W", "-n", activity)
	if err != nil {
		return "", err
	}
	state, ok := "", false
	for _, line := range strings.Split(string(launched), "\n") {
		switch strings.TrimSpace(line) {
		case "Status: ok":
			ok = true
		case "LaunchState: COLD":
			state = "COLD"
		case "LaunchState: WARM":
			state = "WARM"
		case "LaunchState: HOT":
			state = "HOT"
		}
	}
	if ok {
		return state, s.Verify(ctx)
	}
	return "", errors.New("Android did not confirm launch of the target app")
}

func (s *Session) Screenshot(ctx context.Context, appID string) ([]byte, error) {
	if !validApp(appID) {
		return nil, ErrForeground
	}
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	if err := s.checkForeground(ctx, appID); err != nil {
		return nil, err
	}
	image, err := s.command(ctx, imageLimit, 8*time.Second, "exec-out", "screencap", "-p")
	if err != nil {
		return nil, err
	}
	config, err := png.DecodeConfig(bytes.NewReader(image))
	if err != nil || config.Width < 1 || config.Height < 1 || config.Width > 16384 || config.Height > 16384 {
		return nil, errors.New("Android did not return a valid PNG screenshot")
	}
	if err := s.checkForeground(ctx, appID); err != nil {
		return nil, err
	}
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	return image, nil
}
