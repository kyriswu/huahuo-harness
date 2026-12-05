package runner

import (
	"context"
	"errors"
	"slices"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func hasBusinessBranch(steps []protocol.Step) bool {
	return slices.ContainsFunc(steps, func(step protocol.Step) bool { return step.Action == "branch" })
}

// The ordinary checkpoint and its event are saved together. A resumed arm must
// use that decision even when its first action has already changed the screen.
func branchDisposition(j *Journal) (bool, error) {
	for i := j.Checkpoint - 1; i >= 0; i-- {
		fork := j.Assignment.Job.Steps[i]
		if fork.Action != "branch" {
			continue
		}
		offset := j.Checkpoint - i
		if offset > fork.FirstSteps+fork.SecondSteps {
			break
		}
		for _, event := range j.Events {
			if event.Kind == "step" && event.StepID == fork.ID && (event.BranchPath == "first" || event.BranchPath == "second") {
				return (offset <= fork.FirstSteps) != (event.BranchPath == "first"), nil
			}
		}
		return false, errors.New("缺少本次分支的选择记录，无法核实应执行的路径。")
	}
	return false, nil
}

func branchFrame(ctx context.Context, session Session, app string, markers []protocol.Locator) ([][]Element, error) {
	if bulk, ok := session.(stateMarkerReader); ok {
		return bulk.StateMarkerFrame(ctx, markers)
	}
	clear, err := clearMarkerScreen(ctx, session, app)
	if err != nil || !clear {
		return nil, err
	}
	reader := proofSession(session)
	parts := make([][]Element, 2)
	for i, marker := range markers {
		parts[i], err = reader.Find(ctx, marker)
		if err != nil {
			return nil, err
		}
	}
	// On drivers without a shared frame, confirm exclusivity in reverse order.
	// A page that changes midway through the reads cannot authorize a tap.
	path := visibleBranch(parts)
	if path == "first" || path == "second" {
		for i := len(markers) - 1; i >= 0; i-- {
			parts[i], err = reader.Find(ctx, markers[i])
			if err != nil {
				return nil, err
			}
		}
		if visibleBranch(parts) != path {
			return nil, nil
		}
	}
	if clear, err = clearMarkerScreen(ctx, session, app); !clear || err != nil {
		return nil, err
	}
	return parts, nil
}

func visibleBranch(frame [][]Element) string {
	if len(frame) != 2 {
		return ""
	}
	a, _ := matchingElement(frame[0], nil, false)
	b, _ := matchingElement(frame[1], nil, false)
	switch {
	case a != nil && b == nil:
		return "first"
	case b != nil && a == nil:
		return "second"
	case a != nil && b != nil:
		return "both"
	default:
		return "neither"
	}
}

func (e Executor) chooseBranch(ctx context.Context, session Session, j *Journal, step protocol.Step) (*protocol.Result, error) {
	if step.Alternative == nil || *step.Alternative == step.Target || step.FirstSteps <= 0 || step.SecondSteps <= 0 || step.FirstSteps+step.SecondSteps >= len(j.Assignment.Job.Steps)-j.Checkpoint-1 {
		return &protocol.Result{Verdict: "blocked", StepID: step.ID, Message: "分支定义不完整，请核对两个页面标志、两条路径和汇合步骤。"}, nil
	}
	probe, cancel := context.WithTimeout(ctx, time.Duration(step.TimeoutMs)*time.Millisecond)
	defer cancel()
	reason := "未读到可判断分支的页面。"
	for probe.Err() == nil {
		frame, err := branchFrame(probe, session, j.Assignment.Job.AppID, []protocol.Locator{step.Target, *step.Alternative})
		if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) {
			return nil, err
		}
		if err == nil && probe.Err() == nil {
			path := visibleBranch(frame)
			switch path {
			case "first", "second":
				label := "第一条"
				if path == "second" {
					label = "第二条"
				}
				return nil, e.appendEvent(j, protocol.Event{Kind: "step", StepID: step.ID, BranchPath: path, Message: "已核实" + label + "路径的页面标志，沿此路径继续。"}, true)
			case "both":
				reason = "两个分支标志同时可见，无法确定路径。"
			case "neither":
				reason = "两个分支标志均未出现。"
			}
		}
		_ = wait(probe, 300*time.Millisecond)
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	result := &protocol.Result{Verdict: "inconclusive", StepID: step.ID, Message: reason + "本次未进入任何分支。"}
	if e.Screenshots {
		evidence, stop := context.WithTimeout(ctx, 4*time.Second)
		defer stop()
		result.Screenshot, _ = captureScoped(evidence, session, func(c context.Context) error {
			clear, err := clearMarkerScreen(c, session, j.Assignment.Job.AppID)
			if err == nil && !clear {
				return ErrUIUnavailable
			}
			return err
		})
	}
	return result, nil
}
