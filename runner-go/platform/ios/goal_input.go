package ios

import (
	"context"
	"encoding/json"
	"huahuo.dev/harness/runner/protocol"
	"time"
)

// Flutter can place a separate action over the empty field. WDA normally
// taps the center before typing. Choose the largest unobstructed interval
// on the field itself when a nested button overlaps the target.
func inputPoint(field protocol.GoalControl, items []protocol.GoalControl) (int, bool, bool) {
	b := field.Bounds
	y := (b[1] + b[3]) / 2
	width := b[2] - b[0]
	if width < 16 || width > 4096 || b[3] <= b[1] {
		return 0, false, false
	}
	blocked := make([]bool, width)
	overlap := false
	for _, c := range items {
		if c.Kind != "Button" && c.Kind != "Link" {
			continue
		}
		r := c.Bounds
		if y < r[1] || y >= r[3] || r[2] <= b[0] || r[0] >= b[2] {
			continue
		}
		overlap = true
		for i := max(0, r[0]-b[0]-8); i < min(width, r[2]-b[0]+8); i++ {
			blocked[i] = true
		}
	}
	if !overlap {
		return 0, false, true
	}
	longest, start := 0, 0
	for i := 0; i < width; {
		if blocked[i] {
			i++
			continue
		}
		j := i
		for j < width && !blocked[j] {
			j++
		}
		if j-i > longest {
			longest, start = j-i, i
		}
		i = j
	}
	if longest < 24 {
		return 0, true, false
	}
	return start + longest/2, true, true
}

func (s *Session) focusUncoveredField(ctx context.Context, ref string, c protocol.GoalControl) (string, error) {
	raw, err := s.HandoffSource(ctx)
	if err != nil {
		return "", err
	}
	items, err := goalControls(raw, s.appID)
	if err != nil {
		return "", err
	}
	x, overlap, ok := inputPoint(c, items)
	if !ok {
		return "", errGoalTarget
	}
	if !overlap {
		return ref, nil
	}
	if !uniqueEmptyInput(items, c, true) {
		return "", errGoalTarget
	}
	if app, e := s.Foreground(ctx); e != nil || app != s.appID {
		return "", ErrAppNotForeground
	}
	if err := s.confirmGoalTarget(ctx, ref, c); err != nil {
		return "", err
	}
	if _, err := s.command(ctx, "POST", "/wda/element/"+ref+"/tap", map[string]int{"x": x, "y": (c.Bounds[3] - c.Bounds[1]) / 2}); err != nil {
		return "", err
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(450 * time.Millisecond):
	}
	raw, err = s.HandoffSource(ctx)
	if err != nil {
		return "", err
	}
	items, err = goalControls(raw, s.appID)
	if err != nil || !uniqueEmptyInput(items, c, false) {
		return "", errGoalTarget
	}
	for _, field := range items {
		if field.Kind != c.Kind || field.Hint != c.Hint {
			continue
		}
		refs, e := s.FindAll(ctx, "-ios predicate string", goalFields)
		if e != nil {
			return "", e
		}
		for _, fresh := range refs {
			bounds, e := s.goalBounds(ctx, fresh)
			if e != nil || bounds != field.Bounds {
				continue
			}
			if err := s.confirmGoalTarget(ctx, fresh, field); err != nil {
				return "", err
			}
			response, e := s.elementCommand(ctx, "GET", fresh, "/attribute/value", nil)
			var value string
			if e != nil || json.Unmarshal(response.Value, &value) != nil || value != "" {
				return "", errGoalTarget
			}
			return fresh, nil
		}
	}
	return "", errGoalTarget
}

func uniqueEmptyInput(items []protocol.GoalControl, c protocol.GoalControl, exact bool) bool {
	if c.Hint == "" {
		return false
	}
	count := 0
	for _, item := range items {
		if item.Kind != c.Kind || item.Hint != c.Hint {
			continue
		}
		if item.Disabled || item.Label != "" || exact && item.Bounds != c.Bounds {
			return false
		}
		count++
	}
	return count == 1
}
