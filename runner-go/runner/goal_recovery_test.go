package runner

import (
	"huahuo.dev/harness/runner/protocol"
	"testing"
)

func TestGoalWritesRequireOwnedValuesAndOneSave(t *testing.T) {
	tag := "QA12345678"
	cp := &GoalCheckpoint{}
	field := protocol.GoalControl{Kind: "input"}
	if canType(cp, field, "QA12345679-note", tag) || canTap(cp, protocol.GoalControl{Label: "保存"}, tag) {
		t.Fatal("foreign write")
	}
	if !canType(cp, field, tag+"-note", tag) {
		t.Fatal("own input denied")
	}
	cp.Inputs = []string{tag + "-note"}
	cp.Receipt.Items = []protocol.GoalControl{{Label: tag + "-note", Kind: "input"}}
	button := protocol.GoalControl{Label: "保存"}
	if !canTap(cp, button, tag) || canTap(cp, button, tag) {
		t.Fatal("duplicate save")
	}
	if canType(cp, field, tag+"-note", tag) {
		t.Fatal("duplicate input")
	}
}

func TestGoalPreflightRebindsUniqueInputButRejectsAmbiguousOrDifferentFields(t *testing.T) {
	old := protocol.GoalControl{ID: "1.1", Kind: "custom", Hint: "正文", Bounds: [4]int{1, 2, 20, 32}}
	changed := old
	changed.ID = "2.3"
	changed.Bounds[3] += 36
	changed.Focus = true
	if c, ok := liveGoalControl(old, []protocol.GoalControl{{ID: "2.2", Kind: "Button"}, changed}, "type"); !ok || c.ID != "2.3" {
		t.Fatal("unique moved field")
	}
	if _, ok := liveGoalControl(old, []protocol.GoalControl{changed, changed}, "type"); ok {
		t.Fatal("duplicate")
	}
	changed.Label = "existing"
	if _, ok := liveGoalControl(old, []protocol.GoalControl{changed}, "type"); ok {
		t.Fatal("occupied")
	}
}

func TestGoalReplaceRequiresOneOwnedCardAndIndependentField(t *testing.T) {
	tag := "QA12345678"
	a, b, c := tag+"-A", tag+"-B", tag+"-C"
	field := protocol.GoalControl{Kind: "input", Label: a}
	cp := GoalCheckpoint{Inputs: []string{a, c}, LastSave: a + "|" + c}
	card := protocol.GoalControl{Label: a + " " + c, Tap: true}
	cp.Receipt.Items = []protocol.GoalControl{field, {Kind: "custom", Label: c}}
	if cp.canReplace(field, b, tag) {
		t.Fatal("unopened object")
	}
	cp.updateOpened(card, []protocol.GoalControl{card, card})
	if cp.canReplace(field, b, tag) {
		t.Fatal("ambiguous object")
	}
	cp.updateOpened(card, []protocol.GoalControl{card})
	if !cp.canReplace(field, b, tag) {
		t.Fatal("owned object rejected")
	}
	cp.Receipt.Items[1].Label = "其他内容"
	if cp.canReplace(field, b, tag) {
		t.Fatal("foreign content")
	}
	cp.Receipt.Items[1].Label = c
	cp.Replacing = true
	if cp.canReplace(field, b, tag) {
		t.Fatal("unsettled replacement")
	}
	cp.Receipt.Items[0].Label = b
	cp.Inputs = append(cp.Inputs, b)
	if !canTap(&cp, protocol.GoalControl{Label: "保存"}, tag) || cp.LastSave != b+"|"+c {
		t.Fatal("replacement not saved")
	}
}

func TestGoalDiscardRequiresVerifiedTestDraft(t *testing.T) {
	previous := []string{"QA12345678-title"}
	items := []protocol.GoalControl{{Kind: "input", Label: previous[0]}, {Kind: "custom", Hint: "正文"}}
	if !ownsGoalDraft(items, previous) || ownsGoalDraft(items, nil) {
		t.Fatal("draft provenance")
	}
	items[1].Label = "用户内容"
	if ownsGoalDraft(items, previous) {
		t.Fatal("foreign field")
	}
	c := protocol.GoalControl{Label: "不保存", Tap: true}
	if canTap(&GoalCheckpoint{}, c, "QA12345678") || !canTap(&GoalCheckpoint{discardAllowed: true}, c, "QA12345678") {
		t.Fatal("discard guard")
	}
}
