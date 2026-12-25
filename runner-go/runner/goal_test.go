package runner

import (
	"huahuo.dev/harness/runner/protocol"
	"testing"
)

func TestGoalControlsHideCredentialsAndRestrictedActions(t *testing.T) {
	items := publicGoal([]protocol.GoalControl{
		{Kind: "input", Label: "13800138000", Tap: true}, {Label: "删除", Tap: true}, {Label: "筛选", Tap: true},
		{Label: "保存", Disabled: true, Tap: true},
	}, "QA12345678", 1)
	if items[0].Label != "已隐藏" || items[0].Tap || items[1].Tap || !items[2].Tap || items[3].Tap || items[2].ID != "1.3" {
		t.Fatal(items)
	}
}
