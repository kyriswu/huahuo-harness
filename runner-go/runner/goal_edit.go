package runner

import (
	"huahuo.dev/harness/runner/protocol"
	"slices"
	"strings"
)

// A replacement may only modify a previously saved field on the unique card
// opened by this run. A second field must still match the saved object.
func (cp *GoalCheckpoint) canReplace(c protocol.GoalControl, value, tag string) bool {
	if cp.Media.Private || cp.Receipt.Protected != "" || c.Kind != "input" || c.Disabled || !goalValue.MatchString(value) ||
		!strings.HasPrefix(value, tag+"-") || slices.Contains(cp.Inputs, value) || !slices.Contains(cp.Inputs, c.Label) ||
		!strings.HasPrefix(c.Label, tag+"-") || cp.OpenedSave == "" || cp.OpenedSave != cp.LastSave || cp.Replacing {
		return false
	}
	saved := strings.Split(cp.LastSave, "|")
	if len(saved) < 2 || !slices.Contains(saved, c.Label) {
		return false
	}
	seen := map[string]bool{}
	for _, item := range cp.Receipt.Items {
		if item.Label == "已隐藏" && (item.Kind == "input" || item.Kind == "custom") {
			return false
		}
		if item.Kind != "input" && item.Kind != "custom" {
			continue
		}
		if !slices.Contains(saved, item.Label) || seen[item.Label] {
			return false
		}
		seen[item.Label] = true
	}
	return len(seen) == len(saved)
}

func (cp *GoalCheckpoint) updateOpened(c protocol.GoalControl, before []protocol.GoalControl) {
	if cp.LastSave == "" || c.Label == "返回" || c.Label == "Back" || commitGoal.MatchString(c.Label) {
		cp.OpenedSave = ""
		return
	}
	saved := strings.Split(cp.LastSave, "|")
	if !strings.HasPrefix(c.Label, "QA") || !c.Tap {
		return
	}
	cp.OpenedSave = ""
	for _, v := range saved {
		if !slices.Contains(strings.Fields(c.Label), v) {
			return
		}
		count := 0
		for _, x := range before {
			if x.Tap && slices.Contains(strings.Fields(x.Label), v) {
				count++
			}
		}
		if count != 1 {
			return
		}
	}
	if !containsValue(cp.Receipt.Items, c.Label) {
		cp.OpenedSave = cp.LastSave
	}
}
