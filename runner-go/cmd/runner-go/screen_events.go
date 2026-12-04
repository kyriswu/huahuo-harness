package main

import (
	"context"
	"errors"
	"time"

	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
)

func (d androidDriver) WatchScreen(ctx context.Context, device protocol.Device, notify func()) error {
	session, err := d.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return err
	}
	return session.WatchScreen(ctx, notify)
}

func (d androidDriver) ReadScreen(ctx context.Context, device protocol.Device) (*protocol.Screen, error) {
	session, err := d.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return nil, err
	}
	firstUnlock := session.UnlockedSinceBoot(ctx)
	power, err := session.ScreenPower(ctx)
	if err != nil {
		return nil, err
	}
	return &protocol.Screen{Display: power.Display, Lock: power.Lock, UnlockedSinceBoot: firstUnlock, KeepAwake: "inactive", ObservedAt: time.Now().UnixMilli()}, nil
}

func (d iosDriver) WatchScreen(ctx context.Context, device protocol.Device, notify func()) error {
	if ios.UsesLegacyProtocol(device.OSVersion) {
		<-ctx.Done()
		return ctx.Err()
	}
	if d.wifi != nil || ios.HardwareHash(device.ConnectionID) != device.HardwareHash {
		<-ctx.Done()
		return ctx.Err()
	}
	return ios.WatchScreen(ctx, device.ConnectionID, notify)
}

func (d iosDriver) ReadScreen(ctx context.Context, device protocol.Device) (*protocol.Screen, error) {
	if d.wifi != nil || ios.HardwareHash(device.ConnectionID) != device.HardwareHash {
		return nil, errors.New("CoreDevice unavailable")
	}
	var state ios.LockState
	var err error
	if !ios.UsesLegacyProtocol(device.OSVersion) {
		state, err = ios.ReadLockState(ctx, device.ConnectionID)
	}
	if err != nil {
		return nil, err
	}
	lock := "unknown"
	if state.PasscodeRequired != nil && *state.PasscodeRequired {
		lock = "locked"
	}
	if d.active != nil {
		if live, ok := d.active.Load(device.HardwareHash); ok {
			check, stop := context.WithTimeout(ctx, 700*time.Millisecond)
			locked, err := live.(*ios.Session).ObserveLock(check)
			stop()
			if ios.UsesLegacyProtocol(device.OSVersion) && errors.Is(err, context.DeadlineExceeded) {
				// This optional sample yielded to the running case. Keep the last
				// observation with its original timestamp until a fresh read succeeds.
				return nil, err
			}
			if err == nil {
				if locked {
					lock = "locked"
				} else {
					lock = "unlocked"
				}
			}
		}
	}
	return &protocol.Screen{Display: "unknown", Lock: lock, PasscodeRequired: state.PasscodeRequired, UnlockedSinceBoot: state.UnlockedSinceBoot, KeepAwake: "unsupported", ObservedAt: time.Now().UnixMilli()}, nil
}
