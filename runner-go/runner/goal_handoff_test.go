package runner

import (
	"huahuo.dev/harness/runner/protocol"
	"testing"
)

func TestGoalLoginNeedsScreenEvidence(t *testing.T) {
	controls := []protocol.GoalControl{{Label: "登录"}, {Label: "输入手机号"}}
	if !needsLogin(publicGoal(controls, "QA12345678", 1)) {
		t.Fatal("missing login challenge")
	}
	if needsLogin(controls[:1]) {
		t.Fatal("login entry alone should not pause")
	}
}
