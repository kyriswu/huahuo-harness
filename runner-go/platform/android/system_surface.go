package android

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Tie the resumed ActivityRecord to its own history entry. Another task can
// have the same package and activity but a different requesting application.
var surfaceRecord = regexp.MustCompile(`ActivityRecord\{([^\s}]+)\s+(u\d+)\s+([^\s}]+/[^\s}]+)\s+t(\d+)[\s}]`)

var surfaceHistory = regexp.MustCompile(`^(?:\*\s+)?Hist\s+#\d+:?\s+ActivityRecord\{`)

type systemSurface struct {
	owner, activity, record string
	forwarded               bool
	screen                  image.Point
}

func surfaceComponent(owner, activity, kind string) bool {
	_, name, ok := strings.Cut(activity, "/")
	if !ok || !component.MatchString(activity) || !strings.HasPrefix(activity, owner+"/") {
		return false
	}
	switch kind {
	case "permission":
		return PermissionController(owner) && strings.HasSuffix(name, ".GrantPermissionsActivity")
	case "file":
		return (owner == "com.android.documentsui" || owner == "com.google.android.documentsui") && (strings.HasSuffix(name, ".DocumentsActivity") || strings.HasSuffix(name, ".picker.PickActivity"))
	case "photo":
		return (owner == "com.android.providers.media.module" || owner == "com.google.android.providers.media.module" || owner == "com.android.providers.media") && strings.HasSuffix(name, ".PhotoPickerActivity")
	}
	return false
}

func resumedSurface(dump []byte, app, kind string) (systemSurface, bool) {
	owner := readForeground(dump)
	if !validApp(app) || owner == "" || owner == app {
		return systemSurface{}, false
	}
	records := append(topActivity.FindAllSubmatch(dump, -1), oldActivity.FindAllSubmatch(dump, -1)...)
	var surface systemSurface
	for _, line := range records {
		m := surfaceRecord.FindStringSubmatch(string(line[1]))
		if len(m) == 0 || !strings.HasPrefix(m[3], owner+"/") {
			continue
		}
		id := strings.Join(m[1:], " ")
		if !surfaceComponent(owner, m[3], kind) || (surface.record != "" && surface.record != id) {
			return systemSurface{}, false
		}
		surface = systemSurface{owner: owner, activity: m[3], record: id}
	}
	if surface.record == "" {
		return systemSurface{}, false
	}
	caller, action := "", ""
	var resultTargets []string
	entries := 0
	inside := false
	for _, line := range strings.Split(string(dump), "\n") {
		line = strings.TrimSpace(line)
		if surfaceHistory.MatchString(line) {
			m := surfaceRecord.FindStringSubmatch(line)
			inside = len(m) != 0 && strings.Join(m[1:], " ") == surface.record
			if inside {
				entries++
			}
			continue
		}
		if !inside {
			continue
		}
		if strings.HasPrefix(line, "launchedFromUid=") || strings.HasPrefix(line, "launchedFromPackage=") {
			for _, f := range strings.Fields(line) {
				if p, ok := strings.CutPrefix(f, "launchedFromPackage="); ok {
					if caller != "" {
						return systemSurface{}, false
					}
					caller = p
				}
			}
		}
		if target, ok := strings.CutPrefix(line, "resultTo="); ok {
			resultTargets = append(resultTargets, target)
		}
		if strings.HasPrefix(line, "Intent {") {
			for _, f := range strings.Fields(line) {
				if a, ok := strings.CutPrefix(f, "act="); ok {
					if action != "" {
						return systemSurface{}, false
					}
					action = a
				}
			}
		}
	}
	if entries != 1 {
		return systemSurface{}, false
	}
	if caller != app {
		// A system file manager can forward a picker intent. Android's
		// result target must still be the original app in this user and task.
		if kind == "permission" || !validApp(caller) || len(resultTargets) != 1 {
			return systemSurface{}, false
		}
		receiver := surfaceRecord.FindStringSubmatch(resultTargets[0])
		picker := strings.Fields(surface.record)
		if len(receiver) == 0 || !strings.HasPrefix(receiver[3], app+"/") ||
			receiver[2] != picker[1] || receiver[4] != picker[3] {
			return systemSurface{}, false
		}
		surface.forwarded = true
	}
	switch kind {
	case "permission":
		return surface, action == "android.content.pm.action.REQUEST_PERMISSIONS"
	case "file":
		return surface, action == "android.intent.action.OPEN_DOCUMENT" || action == "android.intent.action.GET_CONTENT"
	case "photo":
		return surface, action == "android.provider.action.PICK_IMAGES" || action == "android.intent.action.GET_CONTENT"
	}
	return systemSurface{}, false
}

func (s *Session) surfaceOwner(ctx context.Context, app, kind string) (systemSurface, bool, error) {
	if err := s.Verify(ctx); err != nil {
		return systemSurface{}, false, err
	}
	dump, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "activities")
	if err != nil {
		return systemSurface{}, false, err
	}
	frame, ok := resumedSurface(dump, app, kind)
	if !ok {
		return systemSurface{}, false, nil
	}
	packages, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pm", "list", "packages", "-s", frame.owner)
	if err != nil {
		return systemSurface{}, false, err
	}
	if !slices.Contains(strings.Fields(string(packages)), "package:"+frame.owner) {
		return systemSurface{}, false, nil
	}
	if frame.owner == miuiController {
		ok, err := s.miuiPermissionAuthority(ctx, frame.activity)
		if err != nil || !ok {
			return systemSurface{}, false, err
		}
	}
	window, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "window", "displays")
	if err != nil {
		return systemSurface{}, false, err
	}
	focus := focusedWindow.FindAllSubmatch(window, -1)
	displays := documentDisplay.FindAllSubmatch(window, -1)
	size := documentDimensions.FindAllSubmatch(window, -1)
	if len(focus) != 1 || !sameComponent(frame.activity, string(focus[0][1])) || len(displays) != 1 || string(displays[0][1]) != "0" || len(size) != 1 {
		return systemSurface{}, false, nil
	}
	frame.screen.X, _ = strconv.Atoi(string(size[0][1]))
	frame.screen.Y, _ = strconv.Atoi(string(size[0][2]))
	if frame.screen.X <= 0 || frame.screen.Y <= 0 || frame.screen.X > 8192 || frame.screen.Y > 8192 || frame.screen.X*frame.screen.Y > 16_000_000 {
		return systemSurface{}, false, nil
	}
	power, err := s.ScreenPower(ctx)
	if err != nil || power.Display != "on" || power.Lock != "unlocked" {
		return systemSurface{}, false, err
	}
	return frame, true, nil
}

func (s *Session) surfaceNodes(ctx context.Context, app, kind string) (systemSurface, []Node, error) {
	before, ok, err := s.surfaceOwner(ctx, app, kind)
	if err != nil || !ok {
		return systemSurface{}, nil, err
	}
	if before.forwarded {
		// A forwarded picker can resume the handoff. Item selection still
		// needs a person when the picker was not opened directly by the app.
		return before, nil, nil
	}
	nodes, err := s.Hierarchy(ctx, before.owner)
	if err != nil {
		return systemSurface{}, nil, err
	}
	after, ok, err := s.surfaceOwner(ctx, app, kind)
	if err != nil || !ok || after != before {
		return systemSurface{}, nil, err
	}
	for _, n := range nodes {
		if n.Visible && (n.PackageName != before.owner || n.Editable || n.Password) {
			return before, nil, nil
		}
	}
	return before, nodes, nil
}

type permissionFrame struct {
	systemSurface
	text             string
	buttons          []Node
	areas            []image.Rectangle
	accuracy         map[string]Node
	unresolvedChoice bool
	fixedAccuracy    string
}

func (s *Session) inspectPermission(ctx context.Context, app string) (permissionFrame, error) {
	surface, nodes, err := s.surfaceNodes(ctx, app, "permission")
	if err != nil || len(nodes) == 0 {
		return permissionFrame{}, err
	}
	d := readDialog(nodes, surface.owner)
	if d == nil || d.Text == "" || len(d.Buttons) == 0 {
		return permissionFrame{}, nil
	}
	frame := permissionFrame{systemSurface: surface, text: d.Text, buttons: d.Buttons}
	for _, n := range nodes {
		isTitle := n.ResourceID == surface.owner+":id/permission_message"
		if surface.owner == miuiController {
			isTitle = n.ResourceID == surface.owner+":id/alertTitle" && n.Parent == d.root
		}
		if !n.Visible {
			continue
		}
		includeBounds := slices.Contains(d.Buttons, n) || isTitle && n.Text == d.Text
		if !includeBounds {
			// Only checked native radio buttons establish the selected precision.
			id := strings.TrimPrefix(n.ResourceID, surface.owner+":id/")
			switch id {
			case "permission_location_accuracy_radio_fine", "permission_location_accuracy_radio_coarse":
				precision := "precise"
				if id == "permission_location_accuracy_radio_coarse" {
					precision = "approximate"
				}
				if frame.accuracy == nil {
					frame.accuracy = make(map[string]Node, 2)
				}
				_, duplicate := frame.accuracy[precision]
				if duplicate || !n.Checkable || !n.Enabled || !n.Clickable || n.ClassName != "android.widget.RadioButton" {
					frame.unresolvedChoice = true
				}
				frame.accuracy[precision] = n
				includeBounds = true
			case "permission_location_accuracy_coarse_only", "permission_location_accuracy_fine_only":
				if frame.fixedAccuracy != "" {
					frame.unresolvedChoice = true
				}
				frame.fixedAccuracy = "approximate"
				if id == "permission_location_accuracy_fine_only" {
					frame.fixedAccuracy = "precise"
				}
			case "permission_location_accuracy", "permission_location_accuracy_radio_group":
				if frame.accuracy == nil {
					frame.accuracy = make(map[string]Node, 2)
				}
			default:
				if n.Clickable || n.Checkable || strings.HasSuffix(n.ClassName, "RadioButton") || strings.HasSuffix(n.ClassName, "Switch") || strings.HasPrefix(id, "permission_location_accuracy_") {
					frame.unresolvedChoice = true
				}
			}
		}
		if !includeBounds {
			continue
		}
		rect := image.Rect(n.Bounds.Left, n.Bounds.Top, n.Bounds.Right, n.Bounds.Bottom)
		if !rect.In(image.Rectangle{Max: surface.screen}) || rect.Empty() {
			return permissionFrame{}, nil
		}
		for _, prior := range frame.areas {
			if rect.Overlaps(prior) {
				return permissionFrame{}, nil
			}
		}
		frame.areas = append(frame.areas, rect)
	}
	return frame, nil
}

// An unrecognized extra choice cannot be represented by the duration buttons.
// A native denial grants no access and therefore does not depend on precision.
func (f permissionFrame) permits(button Node, accuracy string) bool {
	if accuracy == "" && button.ResourceID == f.owner+":id/permission_deny_button" {
		return true
	}
	if f.unresolvedChoice {
		return false
	}
	if f.fixedAccuracy != "" {
		return len(f.accuracy) == 0 && accuracy == f.fixedAccuracy
	}
	if f.accuracy == nil {
		return accuracy == ""
	}
	fine, coarse := f.accuracy["precise"], f.accuracy["approximate"]
	if len(f.accuracy) != 2 || fine.Checked == coarse.Checked {
		return false
	}
	_, ok := f.accuracy[accuracy]
	return ok
}

func (s *Session) PermissionDialog(ctx context.Context, app, accuracy string) (string, []string, error) {
	frame, err := s.inspectPermission(ctx, app)
	var labels []string
	for _, b := range frame.buttons {
		if frame.permits(b, accuracy) {
			labels = append(labels, b.Text)
		}
	}
	return frame.text, labels, err
}

func (f permissionFrame) permissionTarget(text, label, accuracy string) (Node, bool) {
	if text == "" || f.text != text || label == "" {
		return Node{}, false
	}
	var target Node
	for _, b := range f.buttons {
		if b.Text == label {
			if target.Text != "" || !f.permits(b, accuracy) {
				return Node{}, false
			}
			target = b
		}
	}
	return target, target.Text != ""
}

func (s *Session) ChoosePermission(ctx context.Context, app, expectedText, label, accuracy string) error {
	frame, err := s.inspectPermission(ctx, app)
	if err != nil {
		return err
	}
	target, ok := frame.permissionTarget(expectedText, label, accuracy)
	if !ok {
		return ErrLocator
	}
	if radio, ok := frame.accuracy[accuracy]; ok && !radio.Checked {
		if err := s.tapSurface(ctx, app, "permission", frame.systemSurface, radio.Bounds); err != nil {
			return err
		}
		after, err := s.inspectPermission(ctx, app)
		if err != nil {
			return err
		}
		target, ok = after.permissionTarget(expectedText, label, accuracy)
		if !ok || after.systemSurface != frame.systemSurface || !after.accuracy[accuracy].Checked {
			return ErrLocator
		}
		frame = after
	}
	return s.tapSurface(ctx, app, "permission", frame.systemSurface, target.Bounds)
}

// The permission controller or picker can be reused for another requester
// without a package change. Recheck its exact record at dispatch.
func (s *Session) tapSurface(ctx context.Context, app, kind string, expected systemSurface, b Bounds) error {
	if err := s.Verify(ctx); err != nil {
		return err
	}
	dump, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "activities")
	if err != nil {
		return err
	}
	live, ok := resumedSurface(dump, app, kind)
	if !ok || live.forwarded || live.record != expected.record {
		return ErrForeground
	}
	x, y := b.Left+(b.Right-b.Left)/2, b.Top+(b.Bottom-b.Top)/2
	_, err = s.command(ctx, smallLimit, commandTimeout, "shell", "input", "tap", strconv.Itoa(x), strconv.Itoa(y))
	return err
}

func (s *Session) PermissionScreenshot(ctx context.Context, app, expectedText string) ([]byte, error) {
	frame, err := s.inspectPermission(ctx, app)
	if err != nil {
		return nil, err
	}
	if expectedText == "" || frame.text != expectedText || frame.accuracy != nil || frame.fixedAccuracy != "" || frame.unresolvedChoice {
		return nil, ErrLocator
	}
	raw, err := s.Screenshot(ctx, frame.owner)
	if err != nil {
		return nil, err
	}
	after, err := s.inspectPermission(ctx, app)
	if err != nil {
		return nil, err
	}
	if after.accuracy != nil || after.fixedAccuracy != "" || after.unresolvedChoice || frame.systemSurface != after.systemSurface || frame.text != after.text || !slices.Equal(frame.buttons, after.buttons) || !slices.Equal(frame.areas, after.areas) {
		return nil, ErrUI
	}
	config, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || image.Pt(config.Width, config.Height) != frame.screen {
		return nil, ErrUI
	}
	src, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, ErrUI
	}
	// The backing window may be translucent. Only copy verified OS message
	// and button rectangles; everything between them stays opaque white.
	var box image.Rectangle
	for _, r := range frame.areas {
		box = box.Union(r)
	}
	cropped := image.NewRGBA(image.Rectangle{Max: box.Size()})
	draw.Draw(cropped, cropped.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	for _, r := range frame.areas {
		draw.Draw(cropped, r.Sub(box.Min), src, r.Min, draw.Src)
	}
	var out bytes.Buffer
	if err := png.Encode(&out, cropped); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}
