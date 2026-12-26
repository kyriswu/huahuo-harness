package runner

import (
	"context"
	"errors"
	"net"
	"time"

	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
)

func openGoalSession(ctx context.Context, driver Driver, device protocol.Device, j *Journal) (Session, error) {
	if reopen, ok := driver.(SessionReopener); ok && j.SessionID != "" {
		return reopen.Reopen(ctx, device, j.Assignment.Job.AppID, j.SessionID)
	}
	return driver.Open(ctx, device, j.Assignment.Job.AppID, false)
}

func goalDisconnected(err error) bool {
	var network net.Error
	return errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) || ios.IsSessionLost(err) || errors.As(err, &network)
}

func refreshGoal(ctx context.Context, session Session, phone goalPhone, cp *GoalCheckpoint, tag string) error {
	cp.recheck = true
	defer func() { cp.recheck = false }()
	if err := readGoal(ctx, session, phone, cp, tag, false); err != nil {
		return err
	}
	cp.Receipt.Recovered = true
	cp.Receipt.Shot = ""
	cp.Receipt.Applied = false
	cp.Receipt.Error = ""
	cp.Receipt.Event = ""
	cp.Receipt.ElapsedMs = 0
	return nil
}

// Only the current lease and its original connection can resume. The pending
// action is already durable and the caller may only observe its outcome.
func (s Service) reconnectGoal(ctx context.Context, driver Driver, previous protocol.Device, j *Journal, old Session) (Session, goalPhone, error) {
	deadline, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	closeCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 6*time.Second)
	_ = old.Close(closeCtx)
	stop()
	a := j.Assignment
	for deadline.Err() == nil {
		devices, err := driver.Discover(deadline)
		if err == nil {
			for _, device := range devices {
				if device.HardwareHash != a.HardwareHash || device.ID != previous.ID || device.Platform != previous.Platform || device.IdentityUnconfirmed || device.Connection != "connected" || device.ConnectionID != a.ConnectionID {
					continue
				}
				timing, err := s.Cloud.Reconnect(deadline, a.Lease(), a.HardwareHash)
				if err != nil || timing.ConnectionID != device.ConnectionID {
					continue
				}
				session, err := openGoalSession(deadline, driver, device, j)
				if err != nil {
					continue
				}
				phone, ok := session.(goalPhone)
				if ok {
					version, err := phone.GoalVersion(deadline)
					if err == nil && version == j.Goal.Version && phone.GoalApp() == a.Job.AppID {
						if id, ok := session.(IdentifiedSession); ok {
							j.SessionID = id.SessionID()
						}
						return session, phone, nil
					}
				}
				_ = session.Close(deadline)
				return nil, nil, errors.New("重连时应用或版本无法核实")
			}
		}
		if wait(deadline, time.Second) != nil {
			break
		}
	}
	return nil, nil, ErrDeviceDisconnected
}
