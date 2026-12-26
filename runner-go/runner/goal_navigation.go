package runner

import (
	"context"
	"huahuo.dev/harness/runner/protocol"
	"slices"
	"time"
)

// Only local, reversible dismissals may use a fresh native lookup instead
// of another full accessibility dump. A miss consumes the command. The
// returned frame always comes from a real post-action observation.
type goalNavigator interface {
	GoalNavigate(context.Context, protocol.GoalControl) error
}

func tryLocalNavigation(ctx context.Context, session Session, phone goalPhone, cp *GoalCheckpoint, tag string) (bool, error) {
	nav, ok := phone.(goalNavigator)
	if !ok || cp.Pending.Op != "tap" || cp.Media.StartedCamera || cp.Media.StartedPicker {
		return false, nil
	}
	items := cp.Receipt.Items
	index := slices.IndexFunc(items, func(c protocol.GoalControl) bool { return c.ID == cp.Pending.ID })
	if index < 0 {
		return false, nil
	}
	c := items[index]
	if !c.Tap || c.Disabled || c.Kind != "Button" && c.Kind != "StaticText" {
		return false, nil
	}
	ordinary := c.Kind == "Button" && c.Role == "" && !commitGoal.MatchString(c.Label) && !blockedGoalLabel(c) &&
		!goalValue.MatchString(c.Label) && !cp.sensitive() && !cp.Replacing && cp.OpenedSave == "" &&
		!slices.ContainsFunc(items, func(n protocol.GoalControl) bool {
			return n.Kind == "input" || n.Kind == "custom" || n.Role == "dismiss"
		})
	if !ordinary && (c.Role != "dismiss" || !localDismiss(items, c)) {
		return false, nil
	}
	cp.discardAllowed = false
	if ordinary {
		if count := slices.IndexFunc(items, func(n protocol.GoalControl) bool { return n.ID != c.ID && n.Label == c.Label }); count >= 0 {
			return false, nil
		}
		if c.Bounds[2]-c.Bounds[0] >= 6*(c.Bounds[3]-c.Bounds[1]) {
			return false, nil
		}
	}
	if c.Role == "dismiss" && slices.ContainsFunc(items, func(n protocol.GoalControl) bool {
		return n.Kind == "input" && goalValue.MatchString(n.Label)
	}) {
		// The keyboard may move a sheet after text entry. Confirm the same
		// populated field and the unique exit on the new native frame.
		return false, nil
	}
	if err := nav.GoalNavigate(ctx, c); err != nil {
		return true, err
	}
	cp.Receipt.Applied = true
	if err := wait(ctx, 160*time.Millisecond); err != nil {
		return true, err
	}
	return true, readGoal(ctx, session, phone, cp, tag, false)
}
