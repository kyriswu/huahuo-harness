package android

import (
	"bytes"
	"context"
	"image"
	"image/png"
	"regexp"
	"strings"
	"time"
)

// This limited XPath can be read from the native hierarchy without opening UiAutomator2.
var focusedDescription = regexp.MustCompile(`^//\*\[@content-desc=(?:"([^"]+)"|'([^']+)') and @focused=(?:"true"|'true')\]$`)

func focusDescription(l Locator) string {
	if l.Using == "xpath" {
		if match := focusedDescription.FindStringSubmatch(l.Value); match != nil {
			return match[1] + match[2]
		}
	}
	return ""
}

func describedFocusNode(nodes []Node, app, label string) (Node, bool) {
	var found Node
	for _, node := range nodes {
		if node.PackageName != app || !node.Visible || node.Description != label {
			continue
		}
		if found.Visible {
			return Node{}, false
		}
		found = node
	}
	return found, found.Visible && found.Enabled && found.Focusable && !found.Password
}

// Tap once using the ordinary Android input command. Retain a local visual
// baseline only for a tap inside the uniquely identified input field.
func (s *Session) TapWithFocusReceipt(ctx context.Context, app string, target, after Locator) (func(context.Context) bool, error) {
	label := focusDescription(after)
	if label == "" || NeedsExtendedUI(target) {
		return nil, s.tapVerifiedTarget(ctx, app, target)
	}
	nodes, err := s.Hierarchy(ctx, app)
	if err != nil {
		return nil, err
	}
	matches, err := Match(nodes, app, target)
	if err != nil {
		return nil, err
	}
	if len(matches) != 1 || !matches[0].Enabled {
		return nil, ErrLocator
	}
	tap := matches[0]
	holder, unique := describedFocusNode(nodes, app, label)
	field := image.Rect(tap.Bounds.Left, tap.Bounds.Top, tap.Bounds.Right, tap.Bounds.Bottom)
	holderArea := image.Rect(holder.Bounds.Left, holder.Bounds.Top, holder.Bounds.Right, holder.Bounds.Bottom)
	var observe func(context.Context) bool
	if unique && !holder.Focused && !tap.Password && field.In(holderArea) && withinFocusNode(tap, holder, nodes) {
		read, stop := context.WithTimeout(ctx, 3*time.Second)
		scope, ok := s.focusScope(read, app)
		var before image.Image
		if ok {
			before = s.focusFrame(read, app)
		}
		stop()
		if ok && before != nil && field.In(before.Bounds()) && field.Dy() <= before.Bounds().Dy()/10 {
			observe = func(ctx context.Context) bool {
				return s.observeFocusBlink(ctx, app, scope, before, field)
			}
		}
	}
	return observe, s.Tap(ctx, app, tap.Bounds)
}

func withinFocusNode(node, holder Node, nodes []Node) bool {
	for {
		if node == holder {
			return true
		}
		if node.Parent < 0 || node.Parent >= len(nodes) {
			return false
		}
		node = nodes[node.Parent]
	}
}

type inputFocusScope struct {
	task   foregroundTask
	window string
}

func (s *Session) focusScope(ctx context.Context, app string) (inputFocusScope, bool) {
	power, err := s.ScreenPower(ctx)
	if err != nil || power.Display != "on" || power.Lock != "unlocked" {
		return inputFocusScope{}, false
	}
	task, err := s.foregroundTask(ctx)
	if err != nil || !strings.HasPrefix(task.component, app+"/") {
		return inputFocusScope{}, false
	}
	raw, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "window", "displays")
	windows := focusedWindow.FindAllSubmatch(raw, -1)
	if err != nil || len(windows) != 1 || !sameComponent(task.component, string(windows[0][1])) {
		return inputFocusScope{}, false
	}
	return inputFocusScope{task, strings.TrimSpace(string(windows[0][0]))}, true
}

func (s *Session) focusFrame(ctx context.Context, app string) image.Image {
	raw, err := s.Screenshot(ctx, app)
	if err != nil {
		return nil
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width > 4096 || cfg.Height > 4096 {
		return nil
	}
	frame, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil
	}
	return frame
}

func (s *Session) observeFocusBlink(ctx context.Context, app string, original inputFocusScope, baseline image.Image, field image.Rectangle) bool {
	read, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	if scope, ok := s.focusScope(read, app); !ok || scope != original {
		return false
	}
	var frames focusFrames
	for _, delay := range []time.Duration{0, 100 * time.Millisecond, 270 * time.Millisecond, 140 * time.Millisecond, 350 * time.Millisecond, 190 * time.Millisecond, 70 * time.Millisecond, 240 * time.Millisecond} {
		select {
		case <-read.Done():
			return false
		case <-time.After(delay):
		}
		last := s.focusFrame(read, app)
		if last == nil {
			return false
		}
		if frames.observe(baseline, last, field) {
			scope, ok := s.focusScope(read, app)
			return ok && scope == original
		}
	}
	return false
}

type focusFrames struct {
	previous, current image.Image
}

func (f *focusFrames) observe(baseline, next image.Image, field image.Rectangle) bool {
	if f.current != nil && sameFocusFrame(f.current, next) {
		return false
	}
	blink := f.previous != nil && focusBlink(baseline, f.previous, f.current, next, field)
	f.previous, f.current = f.current, next
	return blink
}

func focusContent(screen image.Rectangle) image.Rectangle {
	// Clocks, battery and navigation indicators are outside this comparison.
	return image.Rect(screen.Min.X, screen.Min.Y+screen.Dy()/24, screen.Max.X, screen.Max.Y-screen.Dy()/36)
}

func sameFocusFrame(first, second image.Image) bool {
	if first.Bounds() != second.Bounds() {
		return false
	}
	content := focusContent(first.Bounds())
	for y := content.Min.Y; y < content.Max.Y; y++ {
		for x := content.Min.X; x < content.Max.X; x++ {
			if first.At(x, y) != second.At(x, y) {
				return false
			}
		}
	}
	return true
}

// A caret is one narrow, almost solid stroke that appears and disappears in
// the tapped field. The field's off frame must match the pre-tap pixels there.
func focusBlink(before, first, middle, last image.Image, field image.Rectangle) bool {
	screen := before.Bounds()
	if first.Bounds() != screen || middle.Bounds() != screen || last.Bounds() != screen {
		return false
	}
	content := focusContent(screen)
	if field.Empty() || !field.In(content) {
		return false
	}
	var stroke image.Rectangle
	changes := 0
	firstMatches, middleMatches := true, true
	for y := content.Min.Y; y < content.Max.Y; y++ {
		for x := content.Min.X; x < content.Max.X; x++ {
			a, b := first.At(x, y), middle.At(x, y)
			if a != last.At(x, y) {
				return false
			}
			inField := image.Pt(x, y).In(field)
			if inField {
				base := before.At(x, y)
				firstMatches = firstMatches && base == a
				middleMatches = middleMatches && base == b
			}
			if a == b {
				continue
			}
			if !inField {
				return false
			}
			stroke = stroke.Union(image.Rect(x, y, x+1, y+1))
			changes++
		}
	}
	return (firstMatches || middleMatches) && stroke.Dy() >= max(8, field.Dy()/3) &&
		stroke.Dx() <= max(2, stroke.Dy()/6) && changes*10 >= stroke.Dx()*stroke.Dy()*9
}
