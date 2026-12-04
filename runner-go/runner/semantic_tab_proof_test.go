package runner

import (
	"context"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type selectedTabPhone struct{ simulatedSession }

func (s *selectedTabPhone) ReadProofTarget(context.Context, protocol.Locator) ([]Element, error) {
	return []Element{{Ref: "selected-tab", Text: "书架", Visible: true}}, nil
}

func TestSelectedTabEvidenceIsReadOnly(t *testing.T) {
	phone := &selectedTabPhone{}
	for _, action := range []string{"assertVisible", "assertText", "wait", "tap", "typeText"} {
		step := step("tab", action)
		j := journal(step)
		scope := stepRecovery{step: step, session: phone, journal: &j}
		result, err := scope.goalSession().Find(t.Context(), step.Target)
		if err != nil || (len(result) > 0) != step.ReadOnlyNavigationCheckpoint() {
			t.Fatalf("%s resolved %#v, %v", action, result, err)
		}
	}
	step := step("tab", "handoff")
	j := journal(step)
	if done, err := (Executor{}).explicitHandoffObserved(t.Context(), phone, &j, step, nil); err != nil || !done {
		t.Fatalf("handoff missed selected tab: %v, %v", done, err)
	}
}
