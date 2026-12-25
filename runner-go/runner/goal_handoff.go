package runner

import (
	"context"
	"huahuo.dev/harness/runner/protocol"
	"strings"
	"time"
)

func needsLogin(items []protocol.GoalControl) bool {
	var login, code bool
	for _, item := range items {
		if strings.Contains(item.Label, "登录") {
			login = true
		}
		if strings.Contains(item.Label, "验证码") || strings.Contains(item.Label, "手机号") {
			code = true
		}
	}
	return login && code
}

func waitForGoalDevice(ctx context.Context, client goalCloud, a protocol.Assignment, session Session, phone goalPhone, cp *GoalCheckpoint, tag string) error {
	var reason string
	for ctx.Err() == nil {
		if lock, ok := session.(interface {
			IsLocked(context.Context) (bool, error)
		}); ok {
			locked, err := lock.IsLocked(ctx)
			if err != nil {
				return err
			}
			if locked {
				reason = "unlock"
			}
		}
		if reason != "unlock" {
			if err := readGoal(ctx, session, phone, cp, tag, cp.Receipt.Frame == 0); err != nil {
				return err
			}
			if !needsLogin(cp.Receipt.Items) {
				cp.Receipt.Assistance = ""
				return nil
			}
			reason = "login"
		}
		// Do not send the login screen or screenshot to the model.
		receipt := protocol.GoalObservation{Seq: cp.Receipt.Seq, Frame: max(1, cp.Receipt.Frame), Version: cp.Version, Items: []protocol.GoalControl{}, Assistance: reason}
		reply, err := client.GoalExchange(ctx, protocol.GoalExchange{Lease: a.Lease(), HardwareHash: a.HardwareHash, ConnectionID: a.ConnectionID, Receipt: receipt})
		if err != nil {
			return err
		}
		if reply.Stop {
			return context.Canceled
		}
		if err := wait(ctx, 2*time.Second); err != nil {
			return err
		}
		reason = ""
	}
	return ctx.Err()
}
