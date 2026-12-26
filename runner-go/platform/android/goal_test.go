package android

import (
	"huahuo.dev/harness/runner/protocol"
	"testing"
)

func TestGoalTooltipRequiresUniqueBounds(t *testing.T) {
	button := protocol.GoalControl{Kind: "Button", Tap: true, Bounds: [4]int{1, 2, 3, 4}}
	tooltip := protocol.GoalControl{Kind: "View", Label: "操作", Bounds: button.Bounds}
	if got := mergeGoalLabels([]protocol.GoalControl{tooltip, button}); len(got) != 1 || got[0].Label != "操作" || !got[0].Tap {
		t.Fatal(got)
	}
	if got := mergeGoalLabels([]protocol.GoalControl{tooltip, button, button}); len(got) != 3 {
		t.Fatal(got)
	}
	tooltip.Bounds[0]++
	if got := mergeGoalLabels([]protocol.GoalControl{tooltip, button}); len(got) != 2 {
		t.Fatal(got)
	}
}
