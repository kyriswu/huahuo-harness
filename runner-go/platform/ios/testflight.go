package ios

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const (
	testFlightPollInterval = 5 * time.Second
	testFlightMaxWait      = 10 * time.Minute
	coreDeviceConnectivity = "com.apple.coredevice.remoteServiceDiscoveryTrustedConnectivityAvailable"
)

var (
	ErrTestFlightConfirmationTimeout = errors.New("超过等待时间，仍未核实到指定的 TestFlight 构建")
	errBuildInventory                = errors.New("无法核对 iPhone 上的花火版本。请保持手机解锁、已配对且在 Mac 上可达，再重试任务。")
	errBuildInventoryTemporary       = fmt.Errorf("CoreDevice 连接暂时不可用: %w", errBuildInventory)
	testFlightBuildNumber            = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._+~-]{0,79}$`)
	coreDevicePermanentDiagnostic    = regexp.MustCompile(`(?i)\b(?:permissions?|not permitted|not authori[sz]ed|developer mode|not paired|unpaired|untrusted|locked)\b`)
	coreDeviceTemporaryDiagnostic    = regexp.MustCompile(`(?i)\b(?:device (?:became unavailable|(?:is|was) (?:disconnected|not connected|offline))|tunnel (?:is|was) (?:disconnected|not connected))\b`)
)

type TestFlightOptions struct {
	AppID           string
	InviteURL       string
	ExpectedVersion string
	ExpectedBuild   string
	Timeout         time.Duration
	CanOpen         bool
	WaitDeadline    time.Time
	BeforeOpen      func(context.Context, time.Time) error
	Report          func(string)
}

// EnsureTestFlightBuild reads only the exact physical device and bundle. If
// provided, the stored WaitDeadline resumes a prior open attempt without replay.
// BeforeOpen must durably record the deadline and authorize the current lease.
func EnsureTestFlightBuild(ctx context.Context, device Device, opts TestFlightOptions) error {
	return ensureTestFlightBuild(ctx, device, opts, runBuildCoreDevice, testFlightPollInterval)
}

func ensureTestFlightBuild(ctx context.Context, device Device, opts TestFlightOptions, run runCommand, poll time.Duration) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !isConnectedDevice(device) || !installedBundleID.MatchString(opts.AppID) {
		return errors.New("核对 TestFlight 版本需要已配对的真机 UDID 与有效的应用 Bundle ID")
	}
	if !testFlightBuildNumber.MatchString(opts.ExpectedVersion) || !testFlightBuildNumber.MatchString(opts.ExpectedBuild) {
		return errors.New("TestFlight 任务缺少有效的版本号或构建号")
	}
	if opts.Timeout == 0 {
		opts.Timeout = testFlightMaxWait
	}
	if opts.Timeout < 10*time.Second || opts.Timeout > testFlightMaxWait {
		return errors.New("TestFlight 安装确认等待时间须为 10 到 600 秒")
	}

	readMatch := func(readCtx context.Context) (bool, error) {
		installed, err := readInstalledBuild(readCtx, device, opts.AppID, run)
		if err != nil {
			return false, err
		}
		if readCtx.Err() != nil {
			return false, readCtx.Err()
		}
		return installed != nil && installed.Version == opts.ExpectedVersion && installed.Build == opts.ExpectedBuild, nil
	}
	deadline := opts.WaitDeadline
	fresh := deadline.IsZero()
	expected := fmt.Sprintf("花火 %s（构建 %s）", opts.ExpectedVersion, opts.ExpectedBuild)
	if fresh {
		match, err := readMatch(ctx)
		if err != nil || match {
			return err
		}
		if !opts.CanOpen {
			return fmt.Errorf("iPhone 当前安装的花火与任务要求的 %s 不符。请核对版本后重新发起批次。", expected)
		}
		if !validTestFlightInvite(opts.InviteURL) {
			return errors.New("TestFlight 邀请链接无效，请使用 Apple 的 HTTPS 邀请链接")
		}
		if opts.BeforeOpen == nil {
			return errors.New("打开 TestFlight 前需要持久化安装确认检查点")
		}
		if opts.Report != nil {
			opts.Report("正在尝试在 iPhone 上打开 TestFlight。")
		}
		deadline = time.Now().Add(opts.Timeout)
	} else if time.Until(deadline) > opts.Timeout {
		return errors.New("TestFlight 安装确认检查点的截止时间无效")
	}

	wait, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	checkDeadline := func() error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !time.Now().Before(deadline) || errors.Is(wait.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("%w。请在 TestFlight 中核对 %s 后重新发起任务。", ErrTestFlightConfirmationTimeout, expected)
		}
		return wait.Err()
	}
	if err := checkDeadline(); err != nil {
		return err
	}
	if fresh {
		if err := opts.BeforeOpen(wait, deadline); err != nil {
			return err
		}
		if err := checkDeadline(); err != nil {
			return err
		}
		// A command failure does not prove the invitation did not open. Keep
		// waiting for the operator even when CoreDevice reports an error.
		_ = openTestFlight(wait, device, opts.InviteURL, run)
		if legacyVersion(device.OSVersion) && opts.Report != nil {
			opts.Report("请在这台 iPhone 上打开任务提供的 TestFlight 邀请并确认安装；保留当前 iOS 系统。")
		}
		if err := checkDeadline(); err != nil {
			return err
		}
	}
	if opts.Report != nil {
		opts.Report(protocol.InstallTestFlight)
	}
	for {
		if err := checkDeadline(); err != nil {
			return err
		}
		match, err := readMatch(wait)
		if deadlineErr := checkDeadline(); deadlineErr != nil {
			return deadlineErr
		}
		if err != nil && !errors.Is(err, errBuildInventoryTemporary) {
			return err
		}
		if match {
			if opts.Report != nil {
				opts.Report(fmt.Sprintf("已核对 iPhone 上安装的 %s，正在继续执行任务。", expected))
			}
			return nil
		}
		select {
		case <-wait.Done():
			return checkDeadline()
		case <-time.After(poll):
		}
	}
}

func temporaryBuildInventoryFailure(output []byte, err error) bool {
	var commandErr *buildCommandError
	var diagnostic string
	if errors.As(err, &commandErr) {
		diagnostic = commandErr.diagnostic
	} else if err != nil {
		diagnostic = err.Error()
	}
	if coreDevicePermanentDiagnostic.MatchString(diagnostic) {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || coreDeviceTemporaryDiagnostic.MatchString(diagnostic) {
		return true
	}
	var result struct {
		Error struct {
			Domain   string
			Code     int
			UserInfo struct {
				CurrentlyAssertableStates struct{ Array []json.RawMessage }
				RequestedDeviceStates     struct{ Array []json.RawMessage }
			}
		}
	}
	if json.Unmarshal(output, &result) != nil || result.Error.Domain != "com.apple.dt.CoreDeviceError" || result.Error.Code != 4016 {
		return false
	}
	current := result.Error.UserInfo.CurrentlyAssertableStates.Array
	if current == nil || len(current) != 0 {
		return false
	}
	for _, state := range result.Error.UserInfo.RequestedDeviceStates.Array {
		var plain string
		if json.Unmarshal(state, &plain) == nil && plain == coreDeviceConnectivity {
			return true
		}
		var wrapped struct{ String string }
		if json.Unmarshal(state, &wrapped) == nil && wrapped.String == coreDeviceConnectivity {
			return true
		}
	}
	return false
}

type buildCommandError struct {
	cause      error
	diagnostic string
}

func (err *buildCommandError) Error() string { return err.cause.Error() }
func (err *buildCommandError) Unwrap() error { return err.cause }

type coreDeviceDiagnostic []byte

func (diagnostic *coreDeviceDiagnostic) Write(chunk []byte) (int, error) {
	const limit = 32 << 10
	size := min(len(chunk), limit-len(*diagnostic))
	*diagnostic = append(*diagnostic, chunk[:size]...)
	return len(chunk), nil
}

func runBuildCoreDevice(ctx context.Context, name string, args ...string) error {
	var diagnostic coreDeviceDiagnostic
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stderr = &diagnostic
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return &buildCommandError{cause: err, diagnostic: string(diagnostic)}
	}
	return nil
}
