package runner

import (
	"context"
	"regexp"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const awakeReviewDuration = 30 * time.Minute
const awakeAppliedMS = 60 * 60 * 1000

var awakeUser = regexp.MustCompile(`^(?:0|[1-9]\d{0,8})$`)

type ScreenAwakeChange struct {
	UserID   string `json:"userId"`
	Original *int   `json:"original"`
	Applied  int    `json:"applied"`
}

type ScreenAwakeReceipt struct {
	Change      ScreenAwakeChange `json:"change"`
	Applied     bool              `json:"applied,omitempty"`
	ReviewUntil int64             `json:"reviewUntil,omitempty"`
}

func (receipt ScreenAwakeReceipt) valid() bool {
	c := receipt.Change
	return awakeUser.MatchString(c.UserID) && c.Applied == awakeAppliedMS && receipt.ReviewUntil >= 0 &&
		(c.Original == nil || (*c.Original >= 0 && *c.Original < c.Applied))
}

type ScreenAwakeDriver interface {
	PrepareAwake(context.Context, protocol.Device) (*ScreenAwakeChange, error)
	ApplyAwake(context.Context, protocol.Device, ScreenAwakeChange) (bool, error)
	RestoreAwake(context.Context, protocol.Device, ScreenAwakeChange) (bool, error)
}

type screenRestoreCloud interface {
	ScreenRestore(context.Context, protocol.ScreenRestoreRequest) (protocol.ScreenRestoreReply, error)
}

func (s Service) publishAwake(hardware, status string) {
	if s.awakeStatus != nil {
		s.awakeStatus.Store(hardware, status)
	}
}

func (s Service) enableAwake(ctx context.Context, j *Journal, device protocol.Device, driver Driver) error {
	power, supported := driver.(ScreenAwakeDriver)
	_, grantSupported := s.Cloud.(screenRestoreCloud)
	if device.Platform != protocol.Android || !supported || !grantSupported {
		return nil
	}
	if j.Awake != nil {
		// An interrupted settings write may already have taken effect. Preserve its receipt.
		return nil
	}
	setting, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	change, err := power.PrepareAwake(setting, device)
	if err != nil || change == nil {
		if err != nil {
			s.publishAwake(device.ID, "unavailable")
		}
		return nil
	}
	timing, err := s.Cloud.Renew(setting, j.Assignment.Lease())
	if err != nil || timing.LeaseExpiresAt <= timing.ServerTime || timing.LeaseExpiresAt-timing.ServerTime > 60_000 {
		s.publishAwake(device.ID, "unavailable")
		return nil
	}
	j.Awake = &ScreenAwakeReceipt{Change: *change}
	if err := s.Store.Save(j); err != nil {
		return err
	}
	applied, err := power.ApplyAwake(setting, device, *change)
	if !applied || err != nil {
		s.publishAwake(device.ID, "unavailable")
		return nil
	}
	j.Awake.Applied = true
	if err := s.Store.Save(j); err != nil {
		return err
	}
	s.publishAwake(device.ID, "active")
	return nil
}

func (s *Service) restoreFinishedAwake(ctx context.Context, active map[string]Journal, devices map[string]protocol.Device, acknowledgments []string) error {
	grant, supported := s.Cloud.(screenRestoreCloud)
	power, android := s.Drivers[protocol.Android].(ScreenAwakeDriver)
	if !supported || !android {
		return nil
	}
	acknowledged := make(map[string]bool, len(acknowledgments))
	for _, runID := range acknowledgments {
		acknowledged[runID] = true
	}
	now := time.Now()
	for _, runID := range orderedAfter(active, s.lastRestoreRun) {
		j := active[runID]
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if j.Result == nil || j.Awake == nil {
			continue
		}
		if j.Result.Verdict == "needs-review" && !acknowledged[runID] && !j.CheckpointSettled {
			if j.Awake.ReviewUntil == 0 {
				j.Awake.ReviewUntil = now.Add(awakeReviewDuration).UnixMilli()
				if err := s.Store.Save(&j); err != nil {
					return err
				}
				active[runID] = j
			}
			if j.Awake.ReviewUntil > now.UnixMilli() {
				continue
			}
		}
		device := devices[j.Assignment.HardwareHash]
		if device.Platform != protocol.Android || device.Connection != "connected" || device.ID != j.Assignment.HardwareHash ||
			device.HardwareHash != j.Assignment.HardwareHash || device.ConnectionID == "" {
			continue
		}
		// A restore can wait on both the cloud and the phone. Attempt one
		// per heartbeat and rotate even when the cloud denies the grant.
		s.lastRestoreRun = runID
		if !restoreAwake(ctx, grant, power, device, runID, j.Awake.Change) {
			s.publishAwake(device.ID, "unavailable")
			return nil
		}
		j.Awake = nil
		if err := s.Store.Save(&j); err != nil {
			return err
		}
		active[runID] = j
		s.publishAwake(device.ID, "inactive")
		return nil
	}
	return nil
}

func restoreAwake(ctx context.Context, grant screenRestoreCloud, power ScreenAwakeDriver, device protocol.Device, runID string, change ScreenAwakeChange) bool {
	request := protocol.ScreenRestoreRequest{RunID: runID, HardwareHash: device.HardwareHash, ConnectionID: device.ConnectionID}
	grantCtx, stopGrant := context.WithTimeout(ctx, 3*time.Second)
	reply, err := grant.ScreenRestore(grantCtx, request)
	stopGrant()
	if err != nil || !leaseToken.MatchString(reply.Token) {
		return false
	}
	defer func() {
		release, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		request.ReleaseToken = reply.Token
		_, _ = grant.ScreenRestore(release, request)
	}()
	restore, stop := context.WithTimeout(ctx, 6*time.Second)
	defer stop()
	done, err := power.RestoreAwake(restore, device, change)
	return done && err == nil
}
