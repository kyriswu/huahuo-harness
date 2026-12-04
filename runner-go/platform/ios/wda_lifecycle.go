package ios

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"huahuo.dev/harness/runner/protocol"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	xcodebuild       = "/usr/bin/xcodebuild"
	wdaLaunchTimeout = 45 * time.Second
	wdaStopTimeout   = 5 * time.Second
)

var (
	ErrWDAAbsent           = errors.New("the configured signed WebDriverAgent is not installed on this iPhone")
	ErrWDAEndpointBinding  = errors.New("install-free WDA startup requires the verified iPhone tunnel or a device-bound loopback forward")
	ErrWDAIdentity         = errors.New("the WDA endpoint reports a different runner bundle")
	ErrWDAAlreadyManaged   = errors.New("this iPhone already has a managed WDA process")
	ErrWDAXcode            = errors.New("Xcode test tooling is unavailable on this Mac")
	ErrWDAStartup          = errors.New("the installed WebDriverAgent did not become ready on the bound route")
	ErrWDAPasscodeRequired = errors.New("iPhone 当前需要在手机上输入锁屏密码。请解锁后重试。")
	managedWDA             sync.Map
)

type WDALaunchOptions struct {
	// BundleID is the installed signed runner. Its WDA build must support
	// binding both the command and screenshot listeners to USE_IP.
	BundleID         string
	UITargetBundleID string
	SignedAppPath    string
	SignedBuild      string
	Timeout          time.Duration
}

// WDAProcess owns the Xcode process it started. An already-running WDA is
// reused without taking ownership, signaled by a nil Done channel.
type WDAProcess struct {
	Endpoint string
	done     chan struct{}
	cancel   context.CancelFunc
}

func (p *WDAProcess) Done() <-chan struct{} { return p.done }

func (p *WDAProcess) Close(ctx context.Context) error {
	if p.cancel == nil {
		return nil
	}
	p.cancel()
	select {
	case <-p.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ProbeInstalledWDA verifies the prerequisites for launching the configured
// installed WDA without starting XCTest or requiring WDA to be running.
func (d Driver) ProbeInstalledWDA(ctx context.Context, device Device, opts WDALaunchOptions) error {
	return d.probeInstalledWDA(ctx, device, opts, runCoreDevice)
}

// Reuse only the signed build selected by this Mac for this UDID.
func (d Driver) PrepareWDABuild(ctx context.Context, device Device) error {
	return d.prepareWDABuild(ctx, device, runCoreDevice)
}

func (d Driver) prepareWDABuild(ctx context.Context, device Device, run runCommand) error {
	o := device.WDAOptions
	if o.SignedAppPath == "" || o.SignedBuild == "" {
		return nil // An externally provisioned WDA is verified by the window read.
	}
	s, _, err := d.lifecycleRoute(device, o)
	if err != nil {
		return err
	}
	build, err := readInstalledBuild(ctx, device, o.BundleID, run)
	if err != nil || build != nil && build.Build == o.SignedBuild {
		return err
	}
	if ready, err := checkWDARoute(ctx, s, o.BundleID); err != nil {
		return err
	} else if ready {
		return ErrSessionInUse
	}
	if err := checkWDALock(ctx, run, device.UDID); err != nil {
		return err
	}
	if !filepath.IsAbs(o.SignedAppPath) || filepath.Ext(o.SignedAppPath) != ".app" ||
		run(ctx, "/usr/bin/codesign", "--verify", "--deep", "--strict", "-R=identifier \""+o.BundleID+"\"", o.SignedAppPath) != nil {
		return errors.New("请在这台 Mac 上重新选择为该 iPhone 签名的测试助手")
	}
	var installErr error
	if legacyVersion(device.OSVersion) {
		_, installErr = runLegacy(ctx, "install", "--udid="+device.UDID, "--path="+o.SignedAppPath)
	} else {
		installErr = run(ctx, "xcrun", "devicectl", "device", "install", "app", "--device", device.UDID, o.SignedAppPath)
	}
	build, err = readInstalledBuild(ctx, device, o.BundleID, run)
	if err != nil {
		return err
	}
	if build == nil || build.Build != o.SignedBuild {
		return errors.Join(errors.New("签名测试助手安装后未能核实版本，请检查该构建是否支持这台 iPhone"), installErr)
	}
	return nil
}

func (d Driver) probeInstalledWDA(ctx context.Context, device Device, opts WDALaunchOptions, run runCommand) error {
	if legacyVersion(device.OSVersion) {
		if _, _, err := d.lifecycleRoute(device, opts); err != nil {
			return err
		}
		return legacyMissingWDA(ctx, device, opts.BundleID)
	}
	// A newly attached USB device can appear before its CoreDevice tunnel is active.
	// Resolve it once during preparation, while preserving normal wireless discovery.
	if device.prepareViaUSB && isConnectedDevice(device) {
		route, err := windowCheckRoute(ctx, device.UDID, "wired", run)
		if err != nil {
			return err
		}
		device = route
		d.Endpoints = nil
	}
	s, _, err := d.lifecycleRoute(device, opts)
	if err != nil {
		return err
	}
	xcode, cancel := context.WithTimeout(ctx, 5*time.Second)
	err = run(xcode, "xcrun", "--find", "xcodebuild")
	cancel()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("%w: %v", ErrWDAXcode, err)
	}
	if err := confirmInstalledWDA(ctx, run, device.UDID, opts.BundleID); err != nil {
		return err
	}
	ready, err := checkWDARoute(ctx, s, opts.BundleID)
	if err != nil || ready {
		return err
	}
	return checkWDALock(ctx, run, device.UDID)
}

// CoreDevice only reports whether a passcode is required. An unsupported or
// unavailable query leaves the normal XCTest startup path available.
func checkWDALock(ctx context.Context, run runCommand, udid string) error {
	check, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	raw, err := coreDeviceJSON(check, run, "device", "info", "lockState", "--device", udid)
	var state struct {
		Info   struct{ Outcome string }
		Result struct{ PasscodeRequired bool }
	}
	if err == nil && json.Unmarshal(raw, &state) == nil && state.Info.Outcome == "success" && state.Result.PasscodeRequired {
		return ErrWDAPasscodeRequired
	}
	return ctx.Err()
}

// StartInstalledWDA launches only the WDA already installed on the exact paired
// device. The caller owns the lifetime through ctx or Close. Device pairing,
// developer setup, signed provisioning and any loopback forward are already
// established externally.
func (d Driver) StartInstalledWDA(ctx context.Context, device Device, opts WDALaunchOptions) (*WDAProcess, error) {
	return d.startInstalledWDA(ctx, device, opts, runCoreDevice, exec.CommandContext)
}

type commandContext func(context.Context, string, ...string) *exec.Cmd

const earlyXCTestExit = "test runner exited with code 74 before establishing connection"

type wdaOutput struct {
	prefix          bytes.Buffer
	overlap         []byte
	handshakeFailed bool
	moments         map[string]int64
	stopCapture     atomic.Bool
}

func (output *wdaOutput) Write(p []byte) (int, error) {
	if output.stopCapture.Load() {
		return len(p), nil
	}
	const limit = 16 * 1024
	remaining := limit - output.prefix.Len()
	_, _ = output.prefix.Write(p[:min(len(p), remaining)])
	// Keep only the first receipt time of each known marker, even after the
	// raw prefix is full. Include overlap for markers split across pipe reads.
	if output.moments == nil {
		output.moments = make(map[string]int64)
	}
	window := bytes.ToLower(append(output.overlap, p...))
	longest := 0
	now := time.Now().UnixMilli()
	for _, m := range handshakeMarkers {
		longest = max(longest, len(m.text))
		if output.moments[m.signal] == 0 && bytes.Contains(window, []byte(m.text)) {
			output.moments[m.signal] = now
		}
	}
	output.handshakeFailed = output.moments["exit-74"] != 0
	tail := window[max(0, len(window)-longest+1):]
	output.overlap = append(output.overlap[:0], tail...)
	return len(p), nil
}

func (output *wdaOutput) timeline() []protocol.DiagnosticMoment {
	var moments []protocol.DiagnosticMoment
	for _, m := range handshakeMarkers {
		if at, ok := output.moments[m.signal]; ok {
			moments = append(moments, protocol.DiagnosticMoment{At: at, Signal: m.signal})
		}
	}
	return moments
}

func (output *wdaOutput) failureSummary() string {
	if output.handshakeFailed {
		return "XCTest 与 Xcode 的控制会话未能建立（退出码 74）。请打开这台 iPhone 的连接记录，按当前连接方式重试。"
	}
	for line := range strings.SplitSeq(output.prefix.String(), "\n") {
		normalized := strings.TrimSpace(line)
		lower := strings.ToLower(normalized)
		if strings.Contains(lower, "test runner exited with code") ||
			strings.Contains(lower, "failed to retrieve test configuration") ||
			strings.Contains(lower, "could not launch the test runner") {
			return normalized
		}
	}
	return ""
}

func (d Driver) startInstalledWDA(ctx context.Context, device Device, opts WDALaunchOptions, run runCommand,
	command commandContext) (*WDAProcess, error) {
	if legacyVersion(device.OSVersion) {
		return d.startLegacyWDA(ctx, device, opts, command)
	}
	s, bind, err := d.lifecycleRoute(device, opts)
	if err != nil {
		return nil, err
	}
	if opts.UITargetBundleID == "" {
		opts.UITargetBundleID = opts.BundleID
	}
	if opts.Timeout == 0 {
		opts.Timeout = wdaLaunchTimeout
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
	timeout := fmt.Errorf("等待 WDA 在当前连接上就绪已超时（%s）：%w", opts.Timeout, context.DeadlineExceeded)
	deadline, cancelDeadline := context.WithTimeoutCause(ctx, opts.Timeout, timeout)
	defer cancelDeadline()
	startupError := func(err error) error {
		if cause := context.Cause(deadline); cause != nil {
			return cause
		}
		return err
	}
	if ready, err := checkWDARoute(deadline, s, opts.BundleID); err != nil {
		return nil, startupError(err)
	} else if ready {
		return &WDAProcess{Endpoint: s.base}, nil
	}
	if err := checkWDALock(deadline, run, device.UDID); err != nil {
		return nil, startupError(err)
	}
	if err := confirmInstalledWDA(deadline, run, device.UDID, opts.BundleID); err != nil {
		return nil, startupError(err)
	}
	working, err := os.MkdirTemp("", "huahuo-wda-")
	if err != nil {
		return nil, err
	}
	recipe := filepath.Join(working, "installed-wda.xctestrun")
	if err := os.WriteFile(recipe, wdaDestinationRecipe(opts.BundleID, opts.UITargetBundleID, bind), 0600); err != nil {
		_ = os.RemoveAll(working)
		return nil, err
	}
	if err := context.Cause(deadline); err != nil {
		_ = os.RemoveAll(working)
		return nil, err
	}
	lifetime, cancel := context.WithCancel(ctx)
	cmd := command(lifetime, xcodebuild, "test-without-building", "-xctestrun", recipe,
		"-destination", "platform=iOS,id="+device.UDID, "-destination-timeout", "10",
		"-parallel-testing-enabled", "NO", "-resultBundlePath", filepath.Join(working, "wda.xcresult"))
	cmd.Dir = working
	diagnostic := new(wdaOutput)
	cmd.Stdout, cmd.Stderr = diagnostic, diagnostic
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin"}
	for _, key := range []string{"HOME", "TMPDIR", "DEVELOPER_DIR", "LANG", "LC_ALL"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	cmd.Cancel = func() error {
		// Xcode can print a runner disconnect while handling our interrupt.
		diagnostic.stopCapture.Store(true)
		return cmd.Process.Signal(os.Interrupt)
	}
	cmd.WaitDelay = wdaStopTimeout
	started := time.Now().UTC()
	if err := cmd.Start(); err != nil {
		cancel()
		_ = os.RemoveAll(working)
		return nil, fmt.Errorf("start Xcode for the installed WDA: %w", err)
	}
	process := &WDAProcess{Endpoint: s.base, done: make(chan struct{}), cancel: cancel}
	reserved = false
	startupFinished := make(chan struct{})
	defer close(startupFinished)
	go func() {
		_ = cmd.Wait()
		cancel()
		// The startup caller needs the finalized xcresult only on exit 74.
		retain := diagnostic.handshakeFailed && d.DiagnosticDir != ""
		if !retain {
			_ = os.RemoveAll(working)
		}
		managedWDA.Delete(device.HardwareHash)
		close(process.done)
		if retain {
			<-startupFinished
			_ = os.RemoveAll(working)
		}
	}()
	if err := waitForWDARoute(deadline, process, s, opts.BundleID); err != nil {
		diagnostic.stopCapture.Store(true)
		waitErr := startupError(err)
		cleanup, cancelCleanup := context.WithTimeout(context.Background(), wdaStopTimeout+time.Second)
		defer cancelCleanup()
		closed := process.Close(cleanup)
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		// An explicit handshake failure can precede a slow Xcode exit. For
		// deadline expiry, only a marker captured before cleanup is evidence.
		if closed == nil && (errors.Is(waitErr, ErrWDAStartup) || (waitErr == timeout && diagnostic.handshakeFailed)) {
			if detail := diagnostic.failureSummary(); detail != "" {
				cause := fmt.Errorf("%w: %s", ErrWDAStartup, detail)
				if diagnostic.handshakeFailed && d.DiagnosticDir != "" {
					return nil, recordWDAFailure(d.DiagnosticDir, working, device, opts.BundleID, cmd.Process.Pid, cmd.ProcessState.ExitCode(), started, diagnostic, d.RouteHistory.recent(device.HardwareHash, started), cause)
				}
				return nil, cause
			}
		}
		return nil, waitErr
	}
	diagnostic.stopCapture.Store(true)
	return process, nil
}

func (d Driver) lifecycleRoute(device Device, opts WDALaunchOptions) (*Session, string, error) {
	if !isConnectedDevice(device) || !bundlePattern.MatchString(opts.BundleID) {
		return nil, "", errors.New("WDA startup requires the verified iPhone and its existing signed runner bundle ID")
	}
	if opts.UITargetBundleID != "" && !bundlePattern.MatchString(opts.UITargetBundleID) {
		return nil, "", errors.New("invalid iOS UI target bundle ID")
	}
	if opts.Timeout < 0 || opts.Timeout > 2*time.Minute {
		return nil, "", errors.New("invalid WDA startup timeout")
	}
	device.WDAOptions.BundleID = opts.BundleID
	s, err := d.connection(device)
	if err != nil {
		return nil, "", err
	}
	bind, err := wdaDeviceBinding(s.base, device)
	return s, bind, err
}

func wdaDeviceBinding(endpoint string, device Device) (string, error) {
	origin, err := url.Parse(endpoint)
	if err != nil {
		return "", ErrWDAEndpointBinding
	}
	ip, err := netip.ParseAddr(origin.Hostname())
	if err == nil && ip.IsLoopback() {
		// A device-bound usbmux forward can expose a different host-side port.
		return "127.0.0.1", nil
	}
	if err == nil && endpoint == device.WDAEndpoint && origin.Scheme == "http" && origin.Port() == wdaPort &&
		ip.Is6() && ip.Zone() == "" && strings.HasPrefix(ip.String(), "fd") {
		return ip.String(), nil
	}
	return "", ErrWDAEndpointBinding
}

func confirmInstalledWDA(ctx context.Context, run runCommand, udid, bundleID string) error {
	raw, err := coreDeviceJSON(ctx, run, "device", "info", "apps", "--device", udid, "--include-all-apps", "--bundle-id", bundleID)
	if err != nil {
		return err
	}
	var inventory struct {
		Info   struct{ Outcome string }
		Result struct {
			Apps []struct{ BundleIdentifier string }
		}
	}
	if err := json.Unmarshal(raw, &inventory); err != nil || inventory.Info.Outcome != "success" || inventory.Result.Apps == nil {
		return errors.New("CoreDevice did not return verified WDA app inventory")
	}
	matches := 0
	for _, app := range inventory.Result.Apps {
		if app.BundleIdentifier == bundleID {
			matches++
		}
	}
	if matches == 0 {
		return ErrWDAAbsent
	}
	if matches != 1 {
		return errors.New("CoreDevice returned ambiguous WDA app inventory")
	}
	return nil
}

func checkWDARoute(ctx context.Context, s *Session, bundleID string) (bool, error) {
	budget := 2 * time.Second
	if p, ok := s.client.Transport.(*pairedWDATransport); ok && p.requested == "wifi" {
		// Establishing a trusted wireless app-container service can take longer than a USB request.
		budget = 8 * time.Second
	}
	probe, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	response, err := s.request(probe, http.MethodGet, "/status", nil)
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if err != nil {
		return false, nil
	}
	status, err := decodeValue[struct {
		Ready bool
		OS    struct{ Name string }
		Build struct{ ProductBundleIdentifier string }
	}](response)
	if err != nil || !status.Ready {
		return false, nil
	}
	expected := strings.TrimSuffix(bundleID, ".xctrunner")
	actual := status.Build.ProductBundleIdentifier
	if (actual != bundleID && actual != expected) ||
		(!strings.EqualFold(status.OS.Name, "iOS") && !strings.EqualFold(status.OS.Name, "iPadOS")) {
		return false, ErrWDAIdentity
	}
	return true, nil
}

func waitForWDARoute(ctx context.Context, process *WDAProcess, s *Session, bundleID string) error {
	ticker := time.NewTicker(350 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-process.done:
			return ErrWDAStartup
		default:
		}
		ready, err := checkWDARoute(ctx, s, bundleID)
		if err != nil {
			return err
		}
		if ready {
			select {
			case <-process.done:
				return ErrWDAStartup
			default:
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-process.done:
			return ErrWDAStartup
		case <-ticker.C:
		}
	}
}

// The only substitution values have been validated as bundle IDs or IP
// literals. UseDestinationArtifacts tells Xcode to use the installed test
// host/plugin and explicitly disallows local paths that could cause an install.
func wdaDestinationRecipe(bundleID, targetID, bind string) []byte {
	return []byte(fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>TestConfigurations</key>
  <array><dict>
    <key>Name</key><string>Installed WebDriverAgent</string>
    <key>IsEnabled</key><true/>
    <key>TestTargets</key>
    <array><dict>
      <key>BlueprintName</key><string>WebDriverAgentRunner</string>
      <key>ProductModuleName</key><string>WebDriverAgentRunner</string>
      <key>IsUITestBundle</key><true/>
      <key>IsXCTRunnerHostedTestBundle</key><true/>
      <key>UseUITargetAppProvidedByTests</key><true/>
      <key>UseDestinationArtifacts</key><true/>
      <key>TestHostBundleIdentifier</key><string>%s</string>
      <key>TestBundleDestinationRelativePath</key><string>__TESTHOST__/PlugIns/WebDriverAgentRunner.xctest</string>
      <key>UITargetAppBundleIdentifier</key><string>%s</string>
      <key>TestingEnvironmentVariables</key><dict/>
      <key>EnvironmentVariables</key><dict>
        <key>USE_IP</key><string>%s</string>
        <key>USE_PORT</key><string>8100</string>
        <key>WDA_PRODUCT_BUNDLE_IDENTIFIER</key><string>%s</string>
      </dict>
    </dict></array>
  </dict></array>
  <key>__xctestrun_metadata__</key><dict><key>FormatVersion</key><integer>2</integer></dict>
</dict>
</plist>
`, bundleID, targetID, bind, strings.TrimSuffix(bundleID, ".xctrunner")))
}
