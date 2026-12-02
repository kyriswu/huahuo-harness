package runner

import (
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestScopedLocationOutcomeCannotInferPrecisionFromGenericGrant(t *testing.T) {
	for _, tc := range []struct {
		name, choice, status, receipt string
		pass                          bool
	}{
		{"unobserved grant", "allow", "", "location_granted", false},
		{"human generic", "whileUsing", "observed", "location_granted", false},
		{"human exclusive business marker", "whileUsing", "observed", "测试完成", false},
		{"human exact", "whileUsing", "observed", "location_approximate_granted_while_using", true},
		{"human correct precision unknown duration", "whileUsing", "observed", "location_approximate_granted", false},
		{"human wrong duration", "whileUsing", "observed", "location_approximate_granted_once", false},
		{"human wrong precision", "whileUsing", "observed", "location_precise_granted_while_using", false},
		{"native checked both", "whileUsing", "acknowledged", "测试完成", true},
		{"native proof retained after reconnect", "whileUsing", "acknowledged", "恢复后已定位", true},
		{"native contradicted", "whileUsing", "acknowledged", "location_precise_granted_while_using", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tap := step("location", "tap")
			tap.After = &protocol.Locator{Using: "id", Value: "feedback"}
			tap.Permission = &protocol.CasePermission{Kind: "location", Choice: tc.choice, Accuracy: "approximate", AfterProvesChoice: true, RequirePrompt: tc.status != ""}
			j := journal(tap)
			j.PendingStep, j.PendingTapProof, j.SystemChoice = tap.ID, true, tc.status
			j.SystemChoiceReadOnly = tc.name == "native proof retained after reconnect"
			phone := &surfacePhone{}
			phone.foreground = fixtureApp
			phone.state = map[string]string{"feedback": tc.receipt}
			r, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), phone, &j)
			if err != nil || r == nil || (r.Verdict == "passed") != tc.pass || len(phone.taps) != 0 || phone.picked != "" {
				t.Fatalf("result=%+v err=%v taps=%v permission=%q", r, err, phone.taps, phone.picked)
			}
		})
	}
}
