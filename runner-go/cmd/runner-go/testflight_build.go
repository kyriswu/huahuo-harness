package main

import (
	"context"
	"errors"
	"time"

	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

type iosTestFlightBuild struct{}

func (iosTestFlightBuild) PrepareVersionBuild(ctx context.Context, device protocol.Device, job protocol.Job, canOpen bool,
	waitDeadline time.Time, beforeOpen func(context.Context, time.Time) error, report func(string)) error {
	build := job.VersionConfig
	if job.Platform != protocol.IOS || device.Platform != protocol.IOS || job.APKID != "" || build == nil ||
		build.InstallMode != "ios_testflight" || build.OSSURL != "" || build.FileHash != "" || build.Delivery != "" || build.ClearData ||
		device.Connection != ios.Connected || device.HardwareHash != ios.HardwareHash(device.ConnectionID) || device.ID != device.HardwareHash ||
		(job.DeviceID != "" && job.DeviceID != device.ID) {
		return runner.ErrVersionBuildUnsupported
	}
	if build.InstallTimeoutMs != 0 && (build.InstallTimeoutMs < 10_000 || build.InstallTimeoutMs > 600_000) {
		return runner.ErrVersionBuildUnsupported
	}
	if job.BuildCheckOnly {
		canOpen = false
		waitDeadline = time.Time{}
	}
	target := ios.Device{UDID: device.ConnectionID, HardwareHash: device.HardwareHash, Connection: device.Connection, OSVersion: device.OSVersion}
	err := ios.EnsureTestFlightBuild(ctx, target, ios.TestFlightOptions{
		AppID: job.AppID, InviteURL: build.TestFlightURL, ExpectedVersion: build.ExpectedVersion, ExpectedBuild: build.ExpectedBuild,
		Timeout: time.Duration(build.InstallTimeoutMs) * time.Millisecond, CanOpen: canOpen, WaitDeadline: waitDeadline, Report: report,
		BeforeOpen: func(actionCtx context.Context, deadline time.Time) error {
			if beforeOpen == nil {
				return runner.ErrVersionBuildLease
			}
			if _, err := (iosDriver{}).route(actionCtx, device); err != nil {
				if actionCtx.Err() != nil {
					return actionCtx.Err()
				}
				return runner.ErrVersionBuildLease
			}
			return beforeOpen(actionCtx, deadline)
		},
	})
	if errors.Is(err, ios.ErrTestFlightConfirmationTimeout) {
		return errors.Join(runner.ErrInstallConfirmationTimeout, err)
	}
	return err
}
