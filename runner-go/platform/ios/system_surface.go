package ios

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"huahuo.dev/harness/runner/protocol"
)

const springBoard = "com.apple.springboard"

var errSystemSurface = errors.New("未能核实当前系统弹窗、选择器或指定选项")

type activeProcess struct {
	BundleID string
	PID      int
}

// WDA can find a SpringBoard alert even when its active application is the
// app under test. Never use that cross-application lookup for a decision.
func (s *Session) systemOwner(ctx context.Context, app, owner string) (bool, error) {
	if app != s.appID || owner == "" || owner == app {
		return false, nil
	}
	active, err := s.Foreground(ctx)
	if err != nil || active != owner {
		return false, err
	}
	locked, err := s.IsLocked(ctx)
	if err != nil || locked {
		return false, err
	}
	state, err := s.AppState(ctx)
	if err != nil || state != 4 {
		return false, err
	}
	apps, err := documentGet[[]activeProcess](ctx, s, "/wda/apps/list")
	if err != nil {
		return false, err
	}
	// Some XCTest versions report only SpringBoard while its native
	// permission alert covers the app. The same session must have seen the
	// target in front, its current bundle-specific state must be foreground,
	// and the native title still has to name that app before any action.
	if owner == springBoard && len(apps) == 1 && apps[0].BundleID == springBoard && apps[0].PID > 0 {
		return s.targetWasForeground.Load(), nil
	}
	return exclusiveAppPair(apps, app, owner), nil
}

func exclusiveAppPair(apps []activeProcess, app, owner string) bool {
	seen := make(map[string]bool, len(apps))
	for _, process := range apps {
		if process.PID <= 0 || seen[process.BundleID] ||
			(process.BundleID != app && process.BundleID != owner && process.BundleID != springBoard) {
			return false
		}
		seen[process.BundleID] = true
	}
	return seen[app] && seen[owner]
}

func (s *Session) permissionName(ctx context.Context) (string, error) {
	if name := s.targetName.Load(); name != nil {
		return *name, nil
	}
	installed, err := ReadInstalledBuild(ctx, s.device, s.appID)
	if err != nil || installed == nil || installed.Name == "" {
		return "", err
	}
	s.targetName.Store(&installed.Name)
	return installed.Name, nil
}

// Only the native title can establish the requested permission. The body is
// the app's usage description and may mention unrelated resources or choices.
var iosPermissionTitle = regexp.MustCompile(`(?i)^(?:APP would like to (?:access|use) (?:the|your) (?:camera|microphone|photos|photo library|location)|allow APP to (?:access|use) (?:the|your) (?:camera|microphone|photos|photo library|location)\?|allow APP to also use your location in the background\?|APP(?:想|想要)(?:访问|使用)(?:您的|你的)?(?:相机|摄像头|麦克风|照片|位置)|允许APP(?:访问|使用)(?:您的|你的)?(?:相机|摄像头|麦克风|照片|位置)吗[？?]|允许APP在后台也使用(?:您的|你的)?位置吗[？?])$`)

func permissionHeading(heading, name string) bool {
	if name == "" || strings.ContainsAny(name, "\r\n“”「」\"") || strings.ContainsAny(heading, "\r\n") {
		return false
	}
	for _, pair := range [][2]string{{"“", "”"}, {"\"", "\""}, {"「", "」"}} {
		quoted := pair[0] + name + pair[1]
		if strings.Count(heading, quoted) == 1 && iosPermissionTitle.MatchString(strings.Replace(heading, quoted, "APP", 1)) {
			return true
		}
	}
	return false
}

type systemPermission struct {
	ref, title      string
	labels, buttons []string
}

func (s *Session) subElements(ctx context.Context, ref, kind string) ([]string, error) {
	reply, err := s.elementCommand(ctx, http.MethodPost, ref, "/elements", map[string]string{"using": "predicate string", "value": "type == '" + kind + "' AND visible == 1 AND enabled == 1"})
	if err != nil {
		return nil, err
	}
	found, err := decodeValue[[]element](reply)
	if err != nil {
		return nil, err
	}
	var refs []string
	for _, e := range found {
		id, err := e.id()
		if err != nil {
			return nil, err
		}
		refs = append(refs, id)
	}
	return refs, nil
}

func (s *Session) inspectPermission(ctx context.Context, app string) (systemPermission, error) {
	return s.inspectNativePermission(ctx, app, permissionHeading)
}

func (s *Session) inspectNativePermission(ctx context.Context, app string, headingMatches func(string, string) bool) (systemPermission, error) {
	var frame systemPermission
	if app != s.appID {
		return frame, nil
	}
	if !s.respectSystemAlerts.Load() {
		// WDA otherwise prefers the app under test even while a SpringBoard
		// alert covers it. This setting changes observation, never consent.
		reply, err := s.command(ctx, http.MethodPost, "/appium/settings", map[string]any{"settings": map[string]bool{"respectSystemAlerts": true}})
		if err != nil {
			return frame, err
		}
		settings, err := decodeValue[struct{ RespectSystemAlerts bool }](reply)
		if err != nil || !settings.RespectSystemAlerts {
			return frame, err
		}
		s.respectSystemAlerts.Store(true)
	}
	ok, err := s.systemOwner(ctx, app, springBoard)
	if err != nil || !ok {
		return frame, err
	}
	ref, err := s.FindUnique(ctx, "-ios predicate string", "type == 'XCUIElementTypeAlert' AND visible == 1")
	if err != nil || ref == "" {
		return frame, err
	}
	title, err := documentGet[string](ctx, s, "/element/"+ref+"/attribute/label")
	if err != nil {
		return frame, err
	}
	name, err := s.permissionName(ctx)
	if err != nil || !headingMatches(title, name) {
		return frame, err
	}
	buttons, err := s.subElements(ctx, ref, "XCUIElementTypeButton")
	if err != nil || len(buttons) == 0 || len(buttons) > 12 {
		return frame, err
	}
	labels := make([]string, len(buttons))
	for i, id := range buttons {
		label, err := documentGet[string](ctx, s, "/element/"+id+"/attribute/label")
		if err != nil || strings.TrimSpace(label) == "" {
			return frame, err
		}
		labels[i] = label
	}
	ok, err = s.systemOwner(ctx, app, springBoard)
	if !ok || err != nil {
		return frame, err
	}
	return systemPermission{ref: ref, title: title, buttons: buttons, labels: labels}, nil
}

// Match the trusted receiver at the start of the native title, never only
// the source name. A generic WDA alert may belong to the app underneath.
func (s *Session) DeclinePaste(ctx context.Context, app, expected, label string) (bool, error) {
	frame, err := s.inspectNativePermission(ctx, app, func(title, name string) bool {
		if name == "" || strings.ContainsAny(name, "\r\n“”「」\"") {
			return false
		}
		for _, pair := range [][2]string{{"“", "”"}, {"「", "」"}, {"\"", "\""}} {
			if strings.HasPrefix(title, pair[0]+name+pair[1]) {
				return true
			}
		}
		return false
	})
	if err != nil || frame.title == "" || label == "" || strings.TrimSpace(strings.SplitN(expected, "\n", 2)[0]) != frame.title || protocol.PasteDenial(frame.title, frame.labels) != label {
		return false, err
	}
	_, err = s.elementCommand(ctx, http.MethodPost, frame.buttons[slices.Index(frame.labels, label)], "/click", map[string]any{})
	return true, err
}

func (s *Session) PermissionDialog(ctx context.Context, app string) (string, []string, error) {
	frame, err := s.inspectPermission(ctx, app)
	return frame.title, frame.labels, err
}
func (s *Session) ChoosePermission(ctx context.Context, app, expectedText, label string) error {
	frame, err := s.inspectPermission(ctx, app)
	if err != nil {
		return err
	}
	if label == "" || expectedText == "" || frame.title != expectedText {
		return errSystemSurface
	}
	index := slices.Index(frame.labels, label)
	if index < 0 || slices.Contains(frame.labels[index+1:], label) {
		return errSystemSurface
	}
	_, err = s.elementCommand(ctx, http.MethodPost, frame.buttons[index], "/click", map[string]any{})
	return err
}
func (s *Session) PermissionScreenshot(ctx context.Context, app, expectedText string) ([]byte, error) {
	frame, err := s.inspectPermission(ctx, app)
	if err != nil {
		return nil, err
	}
	if expectedText == "" || frame.title != expectedText {
		return nil, errSystemSurface
	}
	// Some iOS photo prompts contain real library previews. Render only the
	// native heading and actionable buttons, never the whole alert or screen.
	headings, err := s.subElements(ctx, frame.ref, "XCUIElementTypeStaticText")
	if err != nil {
		return nil, err
	}
	var titleRef string
	for _, ref := range headings {
		label, err := documentGet[string](ctx, s, "/element/"+ref+"/attribute/label")
		if err != nil {
			return nil, err
		}
		if label == expectedText {
			if titleRef != "" {
				return nil, errSystemSurface
			}
			titleRef = ref
		}
	}
	if titleRef == "" {
		return nil, errSystemSurface
	}
	var strips []image.Image
	var width, height int
	for _, ref := range append([]string{titleRef}, frame.buttons...) {
		encoded, err := documentGet[string](ctx, s, "/element/"+ref+"/screenshot")
		if err != nil {
			return nil, err
		}
		if len(encoded) == 0 || len(encoded) > screenshotLimit {
			return nil, errSystemSurface
		}
		data, err := base64.StdEncoding.Strict().DecodeString(encoded)
		if err != nil {
			return nil, errSystemSurface
		}
		config, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > 4096 || config.Height > 1024 {
			return nil, errSystemSurface
		}
		width = max(width, config.Width)
		height += config.Height
		if width*height > 8_000_000 {
			return nil, errSystemSurface
		}
		strip, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			return nil, errSystemSurface
		}
		strips = append(strips, strip)
	}
	after, err := s.inspectPermission(ctx, app)
	if err != nil {
		return nil, err
	}
	if frame.ref != after.ref || frame.title != after.title || !slices.Equal(frame.buttons, after.buttons) || !slices.Equal(frame.labels, after.labels) {
		return nil, errSystemSurface
	}
	out := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(out, out.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	y := 0
	for _, strip := range strips {
		rect := strip.Bounds()
		draw.Draw(out, rect.Add(image.Pt((width-rect.Dx())/2, y)), strip, rect.Min, draw.Src)
		y += rect.Dy()
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, out); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}

// defaultActiveApplication only selects XCTest's query root. It does not
// activate an app on the device. Always restore the neutral session routing.
func (s *Session) setQueryRoot(ctx context.Context, bundle string) error {
	reply, err := s.command(ctx, http.MethodPost, "/appium/settings", map[string]any{"settings": map[string]string{"defaultActiveApplication": bundle}})
	if err != nil {
		return err
	}
	v, err := decodeValue[struct{ DefaultActiveApplication string }](reply)
	if err != nil || v.DefaultActiveApplication != bundle {
		return errSystemSurface
	}
	return nil
}

func (s *Session) inspectPicker(ctx context.Context, app, kind, label string, choose bool) (visible bool, matches int, err error) {
	owner := ""
	switch kind {
	case "photo":
		owner = "com.apple.mobileslideshow.photospicker"
	case "file":
		owner = "com.apple.DocumentManager.DocumentsUIService"
	default:
		return false, 0, nil
	}
	if app != s.appID {
		return false, 0, nil
	}
	apps, err := documentGet[[]activeProcess](ctx, s, "/wda/apps/list")
	if err != nil {
		return false, 0, err
	}
	hasOwner := slices.ContainsFunc(apps, func(p activeProcess) bool { return p.BundleID == owner && p.PID > 0 })
	if !hasOwner {
		return false, 0, nil
	}
	// The service can share the foreground with its host. Conflicting apps,
	// an unknown host, or missing accessibility labels require a handoff.
	if !exclusiveAppPair(apps, app, owner) || label == "" || len(label) > 256 || label != strings.TrimSpace(label) ||
		strings.ContainsAny(label, "/\\") || strings.IndexFunc(label, unicode.IsControl) >= 0 {
		return true, 0, nil
	}
	active, err := s.Foreground(ctx)
	if err != nil || active != owner && active != app {
		return true, 0, err
	}
	if active == app {
		settings, readErr := documentGet[struct{ DefaultActiveApplication string }](ctx, s, "/appium/settings")
		if readErr != nil || settings.DefaultActiveApplication != "auto" && settings.DefaultActiveApplication != app {
			return true, 0, readErr
		}
		defer func() {
			restore, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			if restoreErr := s.setQueryRoot(restore, settings.DefaultActiveApplication); restoreErr != nil {
				err = errors.Join(err, restoreErr)
				matches = 0
			}
		}()
		if err := s.setQueryRoot(ctx, owner); err != nil {
			return true, 0, err
		}
	}
	ok, err := s.systemOwner(ctx, app, owner)
	if err != nil || !ok {
		return true, 0, err
	}
	if alert, err := s.Alert(ctx); err != nil || alert != nil {
		return true, 0, err
	}
	// Query only exact visible items. A quoted label is encoded as an XPath
	// literal, never interpolated as a predicate or used as a file path.
	literal := "'" + label + "'"
	if strings.Contains(label, "'") {
		if strings.Contains(label, "\"") {
			return true, 0, nil
		}
		literal = "\"" + label + "\""
	}
	query := "//XCUIElementTypeCollectionView[@visible='true']//XCUIElementTypeCell[@enabled='true' and @visible='true' and @label=" + literal + "]"
	targets, err := s.FindAll(ctx, "xpath", query)
	if err != nil {
		return true, 0, err
	}
	ok, err = s.systemOwner(ctx, app, owner)
	if !ok || err != nil {
		return true, 0, err
	}
	if choose && len(targets) == 1 {
		_, err = s.elementCommand(ctx, http.MethodPost, targets[0], "/click", map[string]any{})
	}
	return true, len(targets), err
}
func (s *Session) PickerItems(ctx context.Context, app, kind, label string) (bool, int, error) {
	return s.inspectPicker(ctx, app, kind, label, false)
}
func (s *Session) ChoosePickerItem(ctx context.Context, app, kind, label string) error {
	_, matches, err := s.inspectPicker(ctx, app, kind, label, true)
	if err != nil {
		return err
	}
	if matches != 1 {
		return errSystemSurface
	}
	return nil
}
