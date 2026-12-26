package ios

import (
	"context"

	"huahuo.dev/harness/runner/protocol"
)

const goalViewport = "type == 'XCUIElementTypeScrollView' AND visible == 1 AND enabled == 1"

func (s *Session) goalScrollBounds(ctx context.Context) ([4]int, bool) {
	ref, err := s.FindUnique(ctx, "-ios predicate string", goalViewport)
	if err != nil || ref == "" {
		return [4]int{}, false
	}
	b, err := s.goalBounds(ctx, ref)
	return b, err == nil && b[2]-b[0] > 100 && b[3]-b[1] > 160
}

func (s *Session) GoalScroll(ctx context.Context, c protocol.GoalControl, direction string) error {
	if !c.Scroll || c.Kind != "ScrollView" || direction != "up" && direction != "down" {
		return errGoalTarget
	}
	ref, err := s.FindUnique(ctx, "-ios predicate string", goalViewport)
	if err != nil || ref == "" {
		return errGoalTarget
	}
	if err := s.confirmGoalTarget(ctx, ref, c); err != nil {
		return err
	}
	if locked, err := s.IsLocked(ctx); err != nil || locked {
		return errGoalTarget
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return ErrAppNotForeground
	}
	width, height := float64(c.Bounds[2]-c.Bounds[0]), float64(c.Bounds[3]-c.Bounds[1])
	if width <= 100 || height <= 160 {
		return errGoalTarget
	}
	from, to := height*.7, height*.3
	if direction == "up" {
		from, to = to, from
	}
	_, err = s.command(ctx, "POST", "/wda/element/"+ref+"/dragfromtoforduration", map[string]float64{
		"fromX": width / 2, "toX": width / 2, "fromY": from, "toY": to, "duration": 0,
	})
	return err
}
