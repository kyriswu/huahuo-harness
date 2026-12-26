package runner

import (
	"huahuo.dev/harness/runner/protocol"
	"testing"
)

func TestGoalJournalRejectsMixedCaseAndUnacceptedState(t *testing.T) {
	const phone = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const token = "2ef6695c-14db-41a7-a6e2-19f42cd8c733"
	j := Journal{Assignment: protocol.Assignment{Job: protocol.Job{RunID: "run", Platform: protocol.Android, DeviceID: phone, AppID: "app.test", Goal: &protocol.GoalSpec{Capability: "goal.v1", Tag: "QA12345678", Deadline: 1}}, HardwareHash: phone, DeviceID: phone, LeaseToken: token}}
	if err := j.validate(); err != nil {
		t.Fatal(err)
	}
	j.Assignment.Job.Steps = []protocol.Step{{ID: "unexpected"}}
	if j.validate() == nil {
		t.Fatal("case accepted as a goal")
	}
	j.Assignment.Job.Steps = nil
	j.Assignment.ClaimRequestID = token
	j.Goal = &GoalCheckpoint{Version: "1"}
	if j.validate() == nil {
		t.Fatal("unaccepted claim with execution state")
	}
}
