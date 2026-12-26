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

func TestGoalParagraphAndPrivateHeaderAreRedacted(t *testing.T) {
	text := protocol.GoalControl{Kind: "StaticText", Label: "这是一段应该只保留可读性证明的内容。原始文字不会上传到模型。", Bounds: [4]int{10, 160, 340, 245}}
	header := protocol.GoalControl{Kind: "Button", Label: "返回", Tap: true, Bounds: [4]int{8, 40, 44, 80}}
	title := protocol.GoalControl{Kind: "Other", Label: "最近会话", Tap: true, Bounds: [4]int{80, 44, 245, 80}}
	items := publicGoal([]protocol.GoalControl{text, header, title, {Kind: "StaticText", Label: "138****1234"}}, "QA12345678", 1)
	if !items[0].Paragraph || items[0].Label == text.Label || items[3].Label != "已隐藏" {
		t.Fatal(items)
	}
	items = privateNavigation([]protocol.GoalControl{text, header, title})
	if len(items) != 2 || !items[0].Tap || items[1].Tap {
		t.Fatal(items)
	}
	text.Label = "加载中"
	if publicGoal([]protocol.GoalControl{text}, "QA12345678", 1)[0].Paragraph {
		t.Fatal("placeholder")
	}
}
