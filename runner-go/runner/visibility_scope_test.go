package runner

import (
	"context"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type visibleScopePhone struct {
	Session
	used string
}

func (p *visibleScopePhone) Find(context.Context, protocol.Locator) ([]Element, error) {
	p.used = "action"
	return nil, nil
}
func (p *visibleScopePhone) ReadVisibleTarget(context.Context, protocol.Locator) ([]Element, error) {
	p.used = "visibility"
	return nil, nil
}
func (p *visibleScopePhone) ReadProofTarget(context.Context, protocol.Locator) ([]Element, error) {
	p.used = "proof"
	return nil, nil
}
func (p *visibleScopePhone) ReadNavigationDestination(context.Context, protocol.Locator) ([]Element, error) {
	p.used = "navigation"
	return nil, nil
}

func TestNativeVisibilityProofScope(t *testing.T) {
	for _, tc := range []struct {
		assigned, observed string
		navigation         bool
		want               string
	}{
		{"assertVisible", "assertVisible", false, "visibility"},
		{"assertVisible", "assertVisible", true, "navigation"},
		{"tap", "assertVisible", false, "proof"},
		{"tap", "tap", false, "action"},
		{"typeText", "assertVisible", false, "proof"},
		{"typeText", "typeText", false, "action"},
		{"assertText", "assertText", false, "proof"},
		{"wait", "wait", false, "proof"},
	} {
		t.Run(tc.want+"-"+tc.assigned, func(t *testing.T) {
			phone := &visibleScopePhone{}
			step := protocol.Step{ID: "observe", Action: tc.assigned, Target: protocol.Locator{Using: "id", Value: "poster"}}
			j := Journal{Assignment: protocol.Assignment{Job: protocol.Job{Steps: []protocol.Step{step}, Recovery: protocol.Recovery{DiscoverNavigation: tc.navigation}}}}
			step.Action = tc.observed
			r := stepRecovery{session: phone, journal: &j, step: step}
			r.goalSession().Find(t.Context(), step.Target)
			if phone.used != tc.want {
				t.Fatalf("reader = %q, want %q", phone.used, tc.want)
			}
		})
	}
}
