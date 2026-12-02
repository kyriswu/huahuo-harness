package ios

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"

	"huahuo.dev/harness/runner/platform/screenstream"
)

type LockState struct {
	PasscodeRequired  *bool
	UnlockedSinceBoot *bool
}

func readLockState(ctx context.Context, run runCommand, udid string) (LockState, error) {
	if !physicalUDID.MatchString(udid) {
		return LockState{}, errors.New("invalid iPhone identity")
	}
	raw, err := coreDeviceJSON(ctx, run, "device", "info", "lockState", "--device", udid)
	var report struct {
		Info   struct{ Outcome string }
		Result LockState
	}
	if err != nil {
		return LockState{}, err
	}
	if json.Unmarshal(raw, &report) != nil || report.Info.Outcome != "success" ||
		(report.Result.PasscodeRequired == nil && report.Result.UnlockedSinceBoot == nil) {
		return LockState{}, errors.New("CoreDevice lock state unavailable")
	}
	return report.Result, nil
}

func ReadLockState(ctx context.Context, udid string) (LockState, error) {
	return readLockState(ctx, runCoreDevice, udid)
}

func WatchScreen(ctx context.Context, udid string, notify func()) error {
	if !physicalUDID.MatchString(udid) {
		return errors.New("invalid iPhone identity")
	}
	const name = "com.apple.springboard.lockstate"
	cmd := exec.CommandContext(ctx, "xcrun", "devicectl", "device", "notification", "observe", "--device", udid,
		"--name", name, "--session-timeout", "1800", "--timeout", "1810")
	cmd.Env = append(os.Environ(), "NSUnbufferedIO=YES", "LC_ALL=C")
	return screenstream.Observe(cmd, func(line string) bool { return strings.Contains(line, "Observed '"+name+"'") }, notify)
}
