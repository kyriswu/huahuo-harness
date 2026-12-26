package ios

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/internal/goalmedia"
	"huahuo.dev/harness/runner/protocol"
)

var errGoalTarget = errors.New("原生控件无法唯一核实或当前不可点击")
var photoIndex = regexp.MustCompile("^(照片 |Photo )[1-9][0-9]{0,3}$")
var confirmPhotos = regexp.MustCompile("^(添加|Add)( \\([0-9]+/[0-9]+\\))?$")

// A Flutter text run may cease to match the custom editor heuristic during
// transcription or keyboard animation. Keep unowned text local in both cases.
func protectEditor(items []protocol.GoalControl) []protocol.GoalControl {
	for i, c := range items {
		if c.Kind == "StaticText" || c.Kind == "Button" || c.Kind == "Other" {
			if recordStart.MatchString(c.Label) {
				items[i].Role = "record"
				items[i].Label = "外录"
			} else if c.Label == "新建录音" || c.Label == "新建录音\n录下现场(外录)或手机里的声音(内录)" {
				items[i].Role = "recordMenu"
				items[i].Label = "新建录音"
			}
		}
		if c.Kind == "Button" {
			switch c.Label {
			case "语音输入", "听写", "开始听写", "Dictate":
				items[i].Role = "dictate"
			case "开始录音", "Start Recording":
				items[i].Role = "record"
			}
		}
		if c.Tap || c.Kind == "StaticText" {
			switch c.Label {
			case "添加照片", "选择照片", "Add Photo", "Choose Photo":
				items[i].Role = "picker"
			}
		}
		if c.Kind != "StaticText" || goalMarker.MatchString(c.Label) {
			continue
		}
		for _, other := range items {
			b, r := other.Bounds, c.Bounds
			if (other.Kind == "custom" || other.Kind == "Other" && other.Label == "正文") &&
				b[0] <= r[0] && b[1] <= r[1] && b[2] >= r[2] && b[3] >= r[3] {
				items[i].Label = "已隐藏"
				items[i].Tap = false
				break
			}
		}
	}
	return items
}

func (s *Session) GoalNavigate(ctx context.Context, c protocol.GoalControl) error {
	locked, err := s.IsLocked(ctx)
	if err != nil || locked || c.Role != "dismiss" && (c.Role != "" || c.Kind != "Button") {
		return errGoalTarget
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return ErrAppNotForeground
	}
	// Re-resolve the exact native type, hit point, label, bounds and alert.
	if isDismissLayer(c) {
		return s.GoalTap(ctx, c)
	}
	return s.tapLive(ctx, c, c.Label)
}

func (s *Session) goalLiveRef(ctx context.Context, c protocol.GoalControl, label string) (string, error) {
	if (c.Kind != "Button" && c.Kind != "StaticText" && c.Kind != "Other") || label == "" || strings.ContainsAny(label, "'\\%\n\r") {
		return "", errGoalTarget
	}
	query := "type == 'XCUIElementType" + c.Kind + "' AND visible == 1 AND enabled == 1 AND hittable == 1 AND label == '" + label + "'"
	refs, err := s.FindAll(ctx, "-ios predicate string", query)
	if err != nil || len(refs) != 1 {
		return "", errGoalTarget
	}
	if err := s.confirmGoalTarget(ctx, refs[0], c); err != nil {
		return "", err
	}
	return refs[0], nil
}
func (s *Session) tapLive(ctx context.Context, c protocol.GoalControl, label string) error {
	ref, err := s.goalLiveRef(ctx, c, label)
	if err != nil {
		return err
	}
	return s.Tap(ctx, ref)
}

func (s *Session) GoalPhotoTag(tag string) { s.goalPhotoTag = tag }
func (s *Session) GoalFixture(digest string) {
	s.goalFixture = ""
	if b, e := hex.DecodeString(digest); e == nil && len(b) == sha256.Size {
		s.goalFixture = strings.ToLower(digest)
	}
}

// Only a registered test thumbnail may be selected. The bytes, filenames,
// thumbnail indices and digest never leave this session.
func (s *Session) matchesFixture(ctx context.Context, ref string) bool {
	if s.goalFixture == "" && s.goalPhotoTag == "" {
		return false
	}
	encoded, err := documentGet[string](ctx, s, "/element/"+ref+"/screenshot")
	if err != nil || len(encoded) > 2<<20 {
		return false
	}
	b, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(b) == 0 {
		return false
	}
	if s.goalPhotoTag != "" {
		return goalmedia.MatchesThumbnail(s.goalPhotoTag, b)
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]) == s.goalFixture
}

func (s *Session) goalMedia(ctx context.Context, raw string, items []protocol.GoalControl) ([]protocol.GoalControl, bool, error) {
	camera := strings.Contains(raw, "相机选取器") || strings.Contains(raw, "Camera Picker") ||
		strings.Contains(raw, "使用照片") && strings.Contains(raw, "重拍") ||
		strings.Contains(raw, "Use Photo") && strings.Contains(raw, "Retake")
	picker := slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return photoIndex.MatchString(c.Label) }) ||
		slices.ContainsFunc(items, func(c protocol.GoalControl) bool { return c.Label == "拍照" || c.Label == "Take Photo" }) &&
			slices.ContainsFunc(items, func(c protocol.GoalControl) bool {
				return c.Label == "添加照片" || c.Label == "Add Photo" || confirmPhotos.MatchString(c.Label)
			})
	if !camera && !picker {
		return nil, false, nil
	}
	s.goalFixtureLabel = ""
	var out, fixtures []protocol.GoalControl
	review := strings.Contains(raw, "使用照片") || strings.Contains(raw, "Use Photo")
	for _, c := range items {
		if camera {
			if c.Kind != "Button" || c.Disabled {
				continue
			}
			original := c.Label
			switch c.Label {
			case "拍照", "Take Picture", "Take Photo":
				if review {
					continue
				}
				c.Role = "shutter"
				c.Label = "快门"
			case "取消", "Cancel":
				c.Role = "dismiss"
				c.Label = "取消拍照"
			case "使用照片", "Use Photo":
				c.Role = "acceptPhoto"
			case "重拍", "Retake":
				c.Role = "dismiss"
			default:
				continue
			}
			if _, err := s.goalLiveRef(ctx, c, original); err != nil {
				continue
			}
			out = append(out, c)
			continue
		}
		switch {
		case photoIndex.MatchString(c.Label):
			if s.goalFixture != "" || s.goalPhotoTag != "" {
				ref, err := s.goalLiveRef(ctx, c, c.Label)
				if err == nil && s.matchesFixture(ctx, ref) {
					fixtures = append(fixtures, c)
				}
			}
		case c.Label == "拍照" || c.Label == "Take Photo":
			if c.Kind == "Button" {
				c.Role = "camera"
				out = append(out, c)
			}
		case c.Label == "返回" || c.Label == "Back" || c.Label == "取消" || c.Label == "Cancel":
			if c.Kind == "Button" {
				c.Role = "dismiss"
				out = append(out, c)
			}
		case confirmPhotos.MatchString(c.Label):
			c.Role = "acceptFixture"
			out = append(out, c)
		case c.Label == "添加照片" || c.Label == "Add Photo":
			c.Tap = false
			out = append(out, c)
		}
	}
	if s.goalSelectedRef != "" && !s.fixtureSelected(ctx) {
		for i, c := range out {
			if c.Role == "acceptFixture" {
				out[i].Tap = false
				out[i].Disabled = true
			}
		}
	}
	if len(fixtures) == 1 {
		c := fixtures[0]
		s.goalFixtureLabel = c.Label
		c.Label = "登记测试图"
		c.Role = "fixture"
		c.Tap = true
		out = append(out, c)
	}
	if len(out) == 0 {
		return nil, true, errGoalTarget
	}
	return out, true, nil
}

// A count change alone cannot establish which asset the picker selected.
func (s *Session) fixtureSelected(ctx context.Context) bool {
	if s.goalSelectedRef == "" {
		return false
	}
	refs, err := s.FindAll(ctx, "-ios predicate string", "selected == 1 AND visible == 1 AND enabled == 1 AND (label BEGINSWITH '照片 ' OR label BEGINSWITH 'Photo ')")
	return err == nil && len(refs) == 1 && refs[0] == s.goalSelectedRef
}

func (s *Session) goalMediaTap(ctx context.Context, c protocol.GoalControl) error {
	label := c.Label
	switch {
	case c.Role == "fixture":
		if !photoIndex.MatchString(s.goalFixtureLabel) {
			return errGoalTarget
		}
		ref, err := s.goalLiveRef(ctx, c, s.goalFixtureLabel)
		if err != nil || !s.matchesFixture(ctx, ref) {
			return errGoalTarget
		}
		s.goalSelectedRef = ref
		return s.Tap(ctx, ref)
	case c.Role == "acceptFixture":
		if !s.fixtureSelected(ctx) {
			return errGoalTarget
		}
		err := s.tapLive(ctx, c, label)
		s.goalSelectedRef = ""
		return err
	case c.Label == "快门" || c.Label == "取消拍照":
		names := []string{"拍照", "Take Picture", "Take Photo"}
		if c.Label == "取消拍照" {
			names = []string{"取消", "Cancel"}
		}
		for _, name := range names {
			ref, err := s.goalLiveRef(ctx, c, name)
			if err == nil {
				return s.Tap(ctx, ref)
			}
		}
		return errGoalTarget
	}
	return s.tapLive(ctx, c, label)
}

// The only audio start is paired with a local, bounded stop. No model,
// network round trip to the planner or user interaction while recording.
func (s *Session) GoalAudio(ctx context.Context, c protocol.GoalControl) (string, error) {
	if c.Role == "record" && c.Label == "外录" {
		return s.runRecording(ctx, c)
	}
	stops := map[string][]string{"语音输入": {"结束听写"}, "听写": {"结束听写"}, "开始听写": {"结束听写"}, "Dictate": {"Stop Dictation"}, "开始录音": {"停止录音", "结束录音"}, "Start Recording": {"Stop Recording"}}
	labels := stops[c.Label]
	if len(labels) == 0 || c.Kind != "Button" || !c.Tap || c.Disabled || (c.Role != "record" && c.Role != "dictate") {
		return "", errGoalTarget
	}
	ref, err := s.goalLiveRef(ctx, c, c.Label)
	if err != nil {
		return "", err
	}
	// A lost start receipt still requires a stop attempt.
	start, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	startErr := s.Tap(start, ref)
	cancel()
	stop, cleanup := context.WithTimeout(context.WithoutCancel(ctx), 8*time.Second)
	defer cleanup()
	sent := false
	for stop.Err() == nil {
		if app, err := s.Foreground(stop); err != nil || app != s.appID {
			break
		}
		if !sent {
			for _, label := range labels {
				target, err := s.goalLiveRef(stop, c, label)
				if err != nil {
					continue
				}
				_ = s.Tap(stop, target)
				sent = true
				break
			}
		} else if _, err := s.goalLiveRef(stop, c, c.Label); err == nil {
			if startErr != nil {
				return "", errGoalTarget
			}
			if c.Role == "record" {
				return "recordingStopped", nil
			}
			return "dictationStopped", nil
		}
		select {
		case <-stop.Done():
		case <-time.After(180 * time.Millisecond):
		}
	}
	return "stopUnconfirmed", errGoalTarget
}

// Inspect only the current application. Screenshots of individual candidates
// stay local. Multiple visible images are ambiguous and cannot authorize saving.
func (s *Session) GoalImage(ctx context.Context) bool {
	if s.goalPhotoTag == "" {
		return false
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return false
	}
	refs, err := s.FindAll(ctx, "-ios predicate string", "type == 'XCUIElementTypeImage' AND visible == 1 AND accessible == 1")
	if err != nil || len(refs) != 1 || !s.matchesFixture(ctx, refs[0]) {
		return false
	}
	app, err := s.Foreground(ctx)
	return err == nil && app == s.appID
}
