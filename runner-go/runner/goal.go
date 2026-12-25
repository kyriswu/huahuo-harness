package runner

import (
	"context"
	"huahuo.dev/harness/runner/protocol"
	"regexp"
)

var goalTag = regexp.MustCompile("^QA[a-f0-9]{8}$")

type GoalCheckpoint struct {
	Version string `json:"version"`
}

type goalCloud interface {
	FinishGoal(context.Context, protocol.Lease, bool) error
}

func (s Service) runGoal(ctx context.Context, j Journal, device protocol.Device, driver Driver) (Journal, error) {
	// The first protocol version only checks the installed build, without launching.
	j.Result = &protocol.Result{Verdict: "blocked", Message: "Goal actions are not available"}
	if !s.SupportsGoals {
		return j, s.Store.Save(&j)
	}
	session, err := driver.Open(ctx, device, j.Assignment.Job.AppID, false)
	if err == nil {
		defer session.Close(ctx)
		j.Result.Message = "Device bound for observation"
	}
	return j, s.Store.Save(&j)
}
