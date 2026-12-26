package android

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"huahuo.dev/harness/runner/protocol"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type GoalSurface struct {
	*Session
	App   string
	touch string
}

func (s *GoalSurface) GoalVersion(ctx context.Context) (string, error) {
	name, code, err := s.InstalledVersion(ctx, s.App)
	return name + " (" + code + ")", err
}

var physicalTouch = regexp.MustCompile(`MotionEvent\(deviceId=\d+, eventTime=(\d+), source=TOUCHSCREEN`)
var focusWindow = regexp.MustCompile(`mCurrentFocus=Window\{[^}]+ ([a-zA-Z0-9_.]+)/`)

func (s *GoalSurface) goalFocus(ctx context.Context) error {
	if err := s.Verify(ctx); err != nil {
		return err
	}
	raw, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "window")
	if err != nil {
		return err
	}
	m := focusWindow.FindSubmatch(raw)
	if len(m) != 2 || string(m[1]) != s.App {
		return ErrForeground
	}
	return nil
}

func (s *GoalSurface) GoalTouch(ctx context.Context) error {
	raw, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "input")
	if err != nil {
		return err
	}
	latest := "0"
	for _, m := range physicalTouch.FindAllSubmatch(raw, -1) {
		value := string(m[1])
		if len(value) > len(latest) || len(value) == len(latest) && value > latest {
			latest = value
		}
	}
	if s.touch != "" && latest != "0" && latest != s.touch {
		return errors.New("检测到外部触屏")
	}
	s.touch = latest
	return nil
}

func (s *GoalSurface) GoalFrame(ctx context.Context) ([]protocol.GoalControl, error) {
	if err := s.goalFocus(ctx); err != nil {
		return nil, err
	}
	raw, err := s.driver.run(ctx, hierarchyLimit, 12*commandTimeout/4, "android", "layout", "--device="+s.connectionID, "--flat", "--no-idle")
	if err != nil {
		return nil, err
	}
	if err := s.goalFocus(ctx); err != nil {
		return nil, err
	}
	var nodes []struct {
		Class        string   `json:"class"`
		Desc         string   `json:"content-desc"`
		Text         string   `json:"text"`
		Bounds       string   `json:"bounds"`
		Interactions []string `json:"interactions"`
		State        []string `json:"state"`
	}
	if json.Unmarshal(raw, &nodes) != nil {
		return nil, ErrUI
	}
	var items []protocol.GoalControl
	for _, n := range nodes {
		bounds, ok := parseBounds(n.Bounds)
		if !ok {
			continue
		}
		kind := n.Class[strings.LastIndex(n.Class, ".")+1:]
		tap := slices.Contains(n.Interactions, "CLICKABLE")
		if kind == "EditText" || slices.Contains(n.Interactions, "EDITABLE") {
			kind = "input"
		}
		if kind == "View" && !tap && slices.Contains(n.Interactions, "FOCUSABLE") && bounds.Bottom-bounds.Top > 350 {
			kind = "custom"
		}
		scroll := slices.Contains(n.Interactions, "SCROLLABLE") && kind != "input" && kind != "custom" && bounds.Bottom-bounds.Top > 200
		label := strings.TrimSpace(n.Text + "\n" + n.Desc)
		if scroll && label == "" {
			label = "可滚动区域"
		}
		if label == "" && !tap && kind != "input" && kind != "custom" {
			continue
		}
		items = append(items, protocol.GoalControl{Kind: kind, Label: label, Tap: tap, Scroll: scroll, Selected: slices.Contains(n.State, "SELECTED"), Disabled: slices.Contains(n.State, "DISABLED"),
			Focus: slices.Contains(n.State, "FOCUSED"), Bounds: [4]int{bounds.Left, bounds.Top, bounds.Right, bounds.Bottom}})
	}
	if len(items) == 0 {
		return nil, ErrUI
	}
	return mergeGoalLabels(items[:min(100, len(items))]), nil
}
func (s *GoalSurface) GoalLaunch(ctx context.Context) error { return s.Launch(ctx, s.App) }
func (s *GoalSurface) GoalTap(ctx context.Context, c protocol.GoalControl) error {
	if err := s.goalFocus(ctx); err != nil {
		return err
	}
	b := c.Bounds
	return s.Tap(ctx, s.App, Bounds{b[0], b[1], b[2], b[3]})
}
func (s *GoalSurface) GoalShot(ctx context.Context) (string, error) {
	if err := s.goalFocus(ctx); err != nil {
		return "", err
	}
	raw, err := s.Screenshot(ctx, s.App)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}
func (s *GoalSurface) GoalApp() string { return s.App }

func (s *GoalSurface) GoalType(ctx context.Context, c protocol.GoalControl, value string) error {
	if !c.Focus {
		if err := s.GoalTap(ctx, c); err != nil {
			return err
		}
		items, err := s.GoalFrame(ctx)
		if err != nil {
			return err
		}
		matching := 0
		for _, item := range items {
			if item.Focus && item.Kind == c.Kind && item.Label == c.Label {
				matching++
			}
		}
		if matching != 1 {
			return errors.New("无法核对输入焦点")
		}
	}
	if err := s.GoalTouch(ctx); err != nil {
		return err
	}
	if err := s.goalFocus(ctx); err != nil {
		return err
	}
	_, err := s.command(ctx, smallLimit, commandTimeout, "shell", "input", "text", value)
	return err
}

func mergeGoalLabels(items []protocol.GoalControl) []protocol.GoalControl {
	groups := map[[4]int][]int{}
	for i, c := range items {
		groups[c.Bounds] = append(groups[c.Bounds], i)
	}
	removed := map[int]bool{}
	for _, slots := range groups {
		if len(slots) != 2 {
			continue
		}
		i, j := slots[0], slots[1]
		if !items[i].Tap {
			i, j = j, i
		}
		button, label := items[i], items[j]
		if button.Kind == "Button" && button.Tap && button.Label == "" && !label.Tap && !label.Scroll && label.Kind != "input" && label.Kind != "custom" && label.Label != "" {
			items[i].Label = label.Label
			removed[j] = true
		}
	}
	out := items[:0]
	for i, c := range items {
		if !removed[i] {
			out = append(out, c)
		}
	}
	return out
}

func (s *GoalSurface) GoalScroll(ctx context.Context, c protocol.GoalControl, direction string) error {
	if !c.Scroll || c.Disabled || direction != "up" && direction != "down" {
		return ErrUI
	}
	if err := s.goalFocus(ctx); err != nil {
		return err
	}
	if err := s.GoalTouch(ctx); err != nil {
		return err
	}
	b := c.Bounds
	if b[2]-b[0] < 100 || b[3]-b[1] < 200 {
		return ErrUI
	}
	x := strconv.Itoa((b[0] + b[2]) / 2)
	from, to := b[1]+(b[3]-b[1])*3/4, b[1]+(b[3]-b[1])/4
	if direction == "up" {
		from, to = to, from
	}
	_, err := s.command(ctx, smallLimit, commandTimeout, "shell", "input", "swipe", x, strconv.Itoa(from), x, strconv.Itoa(to), "450")
	return err
}
