package ios

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

func legacyWDAArgs(device Device, opts WDALaunchOptions) []string {
	target := first(opts.UITargetBundleID, opts.BundleID)
	return []string{"runwda", "--udid=" + device.UDID, "--bundleid=" + target,
		"--testrunnerbundleid=" + opts.BundleID, "--xctestconfig=WebDriverAgentRunner.xctest", "--env=USE_IP=127.0.0.1", "--env=USE_PORT=8100", "--env=HARNESS_PAIRED_WDA=1",
		"--env=WDA_PRODUCT_BUNDLE_IDENTIFIER=" + strings.TrimSuffix(opts.BundleID, ".xctrunner")}
}

func (d Driver) startLegacyWDA(ctx context.Context, device Device, opts WDALaunchOptions, command commandContext) (*WDAProcess, error) {
	s, _, err := d.lifecycleRoute(device, opts)
	if err != nil {
		return nil, err
	}
	if _, loaded := managedWDA.LoadOrStore(device.HardwareHash, struct{}{}); loaded {
		return nil, ErrWDAAlreadyManaged
	}
	reserved := true
	defer func() {
		if reserved {
			managedWDA.Delete(device.HardwareHash)
		}
	}()
	if opts.Timeout == 0 {
		opts.Timeout = wdaLaunchTimeout
	}
	startup, stopStartup := context.WithTimeout(ctx, opts.Timeout)
	defer stopStartup()
	if ready, err := checkWDARoute(startup, s, opts.BundleID); err != nil {
		return nil, err
	} else if ready {
		return &WDAProcess{Endpoint: s.base}, nil
	}
	if err := legacyMissingWDA(startup, device, opts.BundleID); err != nil {
		return nil, legacyError(err)
	}
	// The version-matched Apple developer disk image is an onboarding
	// prerequisite. Do not download, restore or update a phone during a task.
	lifetime, cancel := context.WithCancel(ctx)
	cmd := command(lifetime, legacyTool(), legacyWDAArgs(device, opts)...)
	diagnostic := new(wdaOutput)
	cmd.Stdout, cmd.Stderr = diagnostic, diagnostic
	cmd.Env = legacyEnvironment()
	cmd.Cancel = func() error { diagnostic.stopCapture.Store(true); return cmd.Process.Signal(os.Interrupt) }
	cmd.WaitDelay = wdaStopTimeout
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("start legacy XCTest: %w", err)
	}
	process := &WDAProcess{Endpoint: s.base, done: make(chan struct{}), cancel: cancel}
	reserved = false
	go func() { _ = cmd.Wait(); cancel(); managedWDA.Delete(device.HardwareHash); close(process.done) }()
	if err := waitForWDARoute(startup, process, s, opts.BundleID); err != nil {
		cleanup, stop := context.WithTimeout(context.Background(), wdaStopTimeout+time.Second)
		defer stop()
		_ = process.Close(cleanup)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if p, ok := s.client.Transport.(*pairedWDATransport); ok && p.missingMarker.Load() {
			return nil, legacyError(ErrWDABridgeMissing)
		}
		return nil, errors.Join(legacyError(err), errors.New("请核对所选手机的 iOS 15/16 开发者镜像、WDA 签名和 UI 自动化授权；无需升级手机。"))
	}
	diagnostic.stopCapture.Store(true)
	return process, nil
}
