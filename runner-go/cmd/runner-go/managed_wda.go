package main

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

type managedWDAConfig struct {
	BundleID         string `json:"bundleId"`
	UITargetBundleID string `json:"uiTargetBundleId,omitempty"`
	StartupTimeoutMS int64  `json:"startupTimeoutMs,omitempty"`
	SignedAppPath    string `json:"signedAppPath,omitempty"`
	build            string
}

// The onboarding flow may supply the team's local signed app. Read its build
// once when loading the private config, never during discovery or a heartbeat.
func signedWDABuild(path string) string {
	if !filepath.IsAbs(path) || filepath.Ext(path) != ".app" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "/usr/bin/plutil", "-extract", "CFBundleVersion", "raw", "-o", "-", filepath.Join(path, "Info.plist")).Output()
	if err != nil || len(raw) > 129 {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func (driver iosDriver) wdaOptions(device ios.Device) (ios.WDALaunchOptions, error) {
	var options ios.WDALaunchOptions
	for identifier, config := range driver.managed {
		if !strings.EqualFold(identifier, device.UDID) && identifier != device.HardwareHash {
			continue
		}
		if options.BundleID != "" {
			return ios.WDALaunchOptions{}, errors.New("multiple managed WDA configurations match this iPhone")
		}
		if !strings.HasSuffix(config.BundleID, ".xctrunner") || !appPattern.MatchString(config.BundleID) ||
			(config.UITargetBundleID != "" && !appPattern.MatchString(config.UITargetBundleID)) ||
			config.StartupTimeoutMS < 0 || config.StartupTimeoutMS > 120_000 {
			return ios.WDALaunchOptions{}, errors.New("the configured signed WDA bundle or startup timeout is invalid")
		}
		options = ios.WDALaunchOptions{BundleID: config.BundleID, UITargetBundleID: config.UITargetBundleID,
			SignedAppPath: config.SignedAppPath, SignedBuild: config.build,
			Timeout: time.Duration(config.StartupTimeoutMS) * time.Millisecond}
		if driver.windowCheck != "" {
			options.Timeout = max(options.Timeout, 115*time.Second)
		}
	}
	return options, nil
}

func (driver iosDriver) startWDA(ctx context.Context, device ios.Device) (*ios.WDAProcess, error) {
	// With system Wi-Fi inventory WDA runs independently. Session creation
	// and recovery both verify its configured bundle on the paired address.
	if driver.wifi != nil || device.WDAOptions.BundleID == "" {
		return nil, nil
	}
	return driver.raw.StartInstalledWDA(ctx, device, device.WDAOptions)
}

func stopWDA(process *ios.WDAProcess) {
	if process == nil {
		return
	}
	cleanup, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	_ = process.Close(cleanup)
}

func (driver iosDriver) PreparationKey(d protocol.Device) string {
	o, err := driver.wdaOptions(ios.Device{UDID: d.ConnectionID, HardwareHash: d.HardwareHash})
	if err != nil {
		return "wda-window-v1:invalid-config"
	}
	return "wda-window-v1:" + o.BundleID + ":" + o.UITargetBundleID + ":" + o.SignedBuild
}

func (driver iosDriver) ProbeTools(ctx context.Context, report protocol.Device, _ func(string)) (err error) {
	device, err := driver.route(ctx, report)
	if err != nil {
		return err
	}
	defer func() {
		switch {
		case errors.Is(err, ios.ErrWDAPasscodeRequired):
			err = runner.ErrUnlockRequired
		case errors.Is(err, ios.ErrWDAAbsent):
			err = errors.Join(errors.New("这台 iPhone 缺少测试助手，请在「接入与更新」中为它配置团队签名的 WDA。"), runner.ErrPreparationRetry)
		case errors.Is(err, ios.ErrSessionInUse):
			err = errors.Join(errors.New("iPhone 的测试连接正在使用中。"), runner.ErrPreparationRetry)
		case errors.Is(err, ios.ErrNoVisibleWindow):
			err = errors.Join(err, runner.ErrPreparationRetry)
		}
	}()
	if driver.wifi == nil && device.WDAOptions.SignedAppPath != "" {
		if err := driver.raw.PrepareWDABuild(ctx, device); err != nil {
			return err
		}
	}
	process, err := driver.startWDA(ctx, device)
	if err != nil {
		return err
	}
	defer stopWDA(process)
	return driver.raw.ProbeWindow(ctx, device)
}
