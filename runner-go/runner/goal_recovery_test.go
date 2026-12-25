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
