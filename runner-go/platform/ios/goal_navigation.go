package ios

import (
	"context"
	"regexp"
	"strings"
	"unicode/utf8"

	"huahuo.dev/harness/runner/protocol"
)

// Only native single taps are supported. Keep the gesture descriptions
// separate, so a hold action never inherits the tap permission.
var tapAndHold = regexp.MustCompile(`(?i)^(?:单击|点击|轻点|tap\s+)([^，,。；;\n]{1,20}?)(?:\s*(?:或|，|,|；|;|/|or)\s*)(?:长按|按住|hold|long press)\s*[^，,。；;\n]{1,24}$`)
var maskedNumber = regexp.MustCompile(`^[0-9]{2,4}[*•·xX]{2,8}[0-9]{2,4}$`)

func navigationControls(items []protocol.GoalControl) []protocol.GoalControl {
	// A full-window dismiss layer and an isolated identity row distinguish
	// a drawer header from an address book or an arbitrary list of people.
	var overlay bool
	for _, c := range items {
		if c.Tap && !c.Disabled && c.Bounds[0] == 0 && c.Bounds[1] == 0 && c.Bounds[2] > 200 && c.Bounds[3] > 300 {
			overlay = true
		}
	}
	for i, c := range items {
		if c.Disabled || (c.Kind != "Button" && c.Kind != "StaticText" && c.Kind != "Other") {
			continue
		}
		if match := tapAndHold.FindStringSubmatch(c.Label); match != nil && c.Kind == "Button" && c.Tap {
			if strings.ContainsAny(c.Label, "删除发送支付授权清空上传") {
				continue
			}
			items[i].Label = strings.TrimSpace(match[1])
			items[i].Role = "compound"
		}
	}
	if !overlay {
		return items
	}
	var identity = -1
	for i, c := range items {
		parts := strings.Split(c.Label, "\n")
		if len(parts) > 2 || !maskedNumber.MatchString(strings.TrimSpace(parts[len(parts)-1])) {
			continue
		}
		if identity >= 0 {
			return items
		}
		identity = i
	}
	if identity < 0 {
		return items
	}
	row := items[identity]
	if row.Disabled || row.Bounds[1] > 240 || row.Bounds[3]-row.Bounds[1] > 130 || row.Kind != "Button" && row.Kind != "StaticText" && row.Kind != "Other" {
		return items
	}
	// Separate name and number nodes may be children of the same row.
	// Hide the name as well. Only a unique enclosing hit target can be used.
	if !strings.Contains(row.Label, "\n") {
		parent := -1
		for i, c := range items {
			if i == identity || c.Kind != "Button" && c.Kind != "Other" || !c.Tap || c.Disabled ||
				c.Bounds[0] > row.Bounds[0] || c.Bounds[1] > row.Bounds[1] || c.Bounds[2] < row.Bounds[2] || c.Bounds[3] < row.Bounds[3] ||
				c.Bounds[3]-c.Bounds[1] > 130 {
				continue
			}
			if parent >= 0 {
				return items
			}
			parent = i
		}
		if parent < 0 {
			return items
		}
		identity = parent
		row = items[parent]
	}
	for i, c := range items {
		if c.Bounds[0] >= row.Bounds[0] && c.Bounds[1] >= row.Bounds[1] && c.Bounds[2] <= row.Bounds[2] && c.Bounds[3] <= row.Bounds[3] {
			items[i].Label = "已隐藏"
			items[i].Tap = false
		}
	}
	items[identity].Label = "个人入口"
	items[identity].Role = "identity"
	items[identity].Tap = row.Tap
	return items
}

func (s *Session) tapNavigation(ctx context.Context, target protocol.GoalControl) error {
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return ErrAppNotForeground
	}
	raw, err := s.HandoffSource(ctx)
	if err != nil {
		return err
	}
	items, err := goalControls(raw, s.appID)
	if err != nil {
		return err
	}
	// Use the same native hit test that produced the public frame. Keep
	// original labels local for the actual accessibility lookup.
	if target.Role == "identity" {
		s.markHittable(ctx, items)
	}
	match := -1
	for i, c := range navigationControls(append([]protocol.GoalControl(nil), items...)) {
		if c.Role != target.Role || c.Kind != target.Kind || c.Bounds != target.Bounds || c.Label != target.Label || c.Disabled {
			continue
		}
		if match >= 0 {
			return errGoalTarget
		}
		match = i
	}
	if match < 0 || utf8.RuneCountInString(items[match].Label) > 100 {
		return errGoalTarget
	}
	if target.Role == "compound" {
		return s.tapLive(ctx, target, items[match].Label)
	}
	refs, err := s.FindAll(ctx, "accessibility id", items[match].Label)
	if err != nil || len(refs) != 1 {
		return errGoalTarget
	}
	predicate := goalStaticText
	if target.Kind == "Other" {
		predicate = goalEditors
	} else if target.Kind == "Button" {
		predicate = "type == 'XCUIElementTypeButton' AND visible == 1 AND enabled == 1 AND hittable == 1"
	}
	hits, err := s.FindAll(ctx, "-ios predicate string", predicate)
	if err != nil {
		return errGoalTarget
	}
	for _, ref := range hits {
		if ref == refs[0] {
			if err := s.confirmGoalTarget(ctx, ref, target); err != nil {
				return err
			}
			return s.Tap(ctx, ref)
		}
	}
	return errGoalTarget
}
