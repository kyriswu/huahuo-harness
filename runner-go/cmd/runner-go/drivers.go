package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"io"
	"slices"
	"sync"
	"syscall"
	"time"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

type androidDriver struct{ raw *android.Driver }

func (driver androidDriver) RestoreWirelessRoute(hash, route string) {
	driver.raw.RestoreWirelessRoute(hash, route)
}

func (driver androidDriver) SetReconnectPolicy(hold, requested []string) {
	driver.raw.SetReconnectPolicy(hold, requested)
}

func (driver androidDriver) PrepareAwake(ctx context.Context, device protocol.Device) (*runner.ScreenAwakeChange, error) {
	session, err := driver.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return nil, err
	}
	change, err := session.PrepareAwake(ctx)
	return (*runner.ScreenAwakeChange)(change), err
}

func (driver androidDriver) ApplyAwake(ctx context.Context, device protocol.Device, change runner.ScreenAwakeChange) (bool, error) {
	session, err := driver.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return false, err
	}
	return session.ApplyAwake(ctx, android.AwakeOverride(change))
}

func (driver androidDriver) RestoreAwake(ctx context.Context, device protocol.Device, change runner.ScreenAwakeChange) (bool, error) {
	session, err := driver.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return false, err
	}
	return session.RestoreAwake(ctx, android.AwakeOverride(change))
}

type androidUploadedAPK struct {
	driver *android.Driver
	aapt2  string
	cache  string
}

func (p androidUploadedAPK) PrepareUploadedAPK(ctx context.Context, device protocol.Device, job protocol.Job, canInstall bool,
	beforeInstall func(context.Context) error, download func(context.Context, io.Writer) error, report func(string)) error {
	session, err := p.driver.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return mapAndroidError(err)
	}
	return mapAndroidInstallError(session.EnsureTaskBuild(ctx, android.TaskBuildOptions{
		AppID: job.AppID, APKID: job.APKID, CanInstall: canInstall,
		AAPT2Path: p.aapt2, CacheDir: p.cache, BeforeInstall: beforeInstall, DownloadUploaded: download, Report: report,
	}))
}

func (driver androidDriver) Discover(ctx context.Context) ([]protocol.Device, error) {
	devices, err := driver.raw.Discover(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]protocol.Device, 0, len(devices))
	for _, device := range devices {
		report := protocol.Device{
			ID: device.ID, HardwareHash: device.HardwareHash, ConnectionID: device.ConnectionID, IdentityUnconfirmed: device.IdentityUnconfirmed,
			Model: device.Model, Name: device.Name, OSVersion: device.OSVersion, Connection: device.Connection,
		}
		if device.USB {
			report.DebugTransport = "usb"
		} else if android.IsWirelessRoute(device.ConnectionID) {
			report.DebugTransport = "wireless"
		}
		out = append(out, report)
	}
	return out, nil
}

func (driver androidDriver) Probe(ctx context.Context, device protocol.Device) error {
	session, err := driver.unlockedDevice(ctx, device)
	if err == nil {
		_, err = session.Foreground(ctx)
	}
	return err
}

func (driver androidDriver) unlockedDevice(ctx context.Context, device protocol.Device) (*android.Session, error) {
	session, err := driver.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return nil, err
	}
	power, err := session.ScreenPower(ctx)
	if err != nil {
		return nil, err
	}
	if power.Lock == "locked" || power.Display == "off" {
		return nil, runner.ErrUnlockRequired
	}
	if power.Lock != "unlocked" || power.Display != "on" {
		return nil, errors.Join(errors.New("暂时读不到手机的屏幕状态。"), runner.ErrPreparationRetry)
	}
	return session, nil
}

func (driver androidDriver) PreparationKey(protocol.Device) string {
	return driver.raw.HelperRevision()
}

func (driver androidDriver) ProbeTools(ctx context.Context, device protocol.Device, report func(string)) error {
	session, err := driver.unlockedDevice(ctx, device)
	if err != nil {
		return err
	}
	err = session.ProbeHelper(ctx, func(string) {
		if report != nil {
			report("请在这台手机上确认安装测试助手，完成后 Runner 会自动继续。")
		}
	})
	if android.RetryableHelperCheck(err) {
		return errors.Join(err, runner.ErrPreparationRetry)
	}
	return err
}

func mapAndroidError(err error) error {
	if errors.Is(err, android.ErrIdentity) {
		return errors.Join(runner.ErrDeviceDisconnected, err)
	}
	if errors.Is(err, android.ErrExtendedSessionLost) {
		return errors.Join(runner.ErrSessionLost, err)
	}
	if errors.Is(err, android.ErrForeground) {
		return errors.Join(runner.ErrAppNotForeground, err)
	}
	if errors.Is(err, android.ErrEmptyHierarchy) {
		return errors.Join(runner.ErrPageContentUnavailable, err)
	}
	if errors.Is(err, android.ErrUI) {
		return errors.Join(runner.ErrUIUnavailable, err)
	}
	return err
}

func (driver androidDriver) Open(ctx context.Context, device protocol.Device, appID string, launch bool) (runner.Session, error) {
	session, err := driver.raw.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return nil, mapAndroidError(err)
	}
	if launch {
		if err := session.Launch(ctx, appID); err != nil {
			return nil, mapAndroidError(err)
		}
	}
	return &androidSession{Session: session, appID: appID, process: session.ObserveAppProcess(ctx, appID)}, nil
}

type androidSession struct {
	handoffOrigin  android.HandoffAppTask
	process        android.AppProcess
	inspectDialogs bool
	*android.Session
	appID, runID string
}

func (session androidSession) Foreground(ctx context.Context) (string, error) {
	app, err := session.Session.Foreground(ctx)
	if errors.Is(err, android.ErrForeground) {
		return "", nil
	}
	return app, mapAndroidReadError(err)
}

func (session androidSession) IsLocked(ctx context.Context) (bool, error) {
	screen, err := session.ScreenPower(ctx)
	if err != nil {
		return false, mapAndroidReadError(err)
	}
	switch screen.Lock {
	case "locked":
		return true, nil
	case "unlocked":
		return false, nil
	default:
		return false, runner.ErrUIUnavailable
	}
}

func mapAndroidReadError(err error) error {
	if errors.Is(err, android.ErrADB) {
		return errors.Join(runner.ErrUIUnavailable, err)
	}
	return mapAndroidError(err)
}

func (session androidSession) StateMarkerFrame(ctx context.Context, targets []protocol.Locator) ([][]runner.Element, error) {
	if locked, err := session.IsLocked(ctx); err != nil || locked {
		return nil, err
	}
	locators := make([]android.Locator, len(targets))
	for i, l := range targets {
		locators[i] = android.Locator{Using: l.Using, Value: l.Value}
	}
	nodes, err := session.Session.StateMarkerFrame(ctx, session.appID, locators)
	if err != nil || nodes == nil {
		return nil, mapAndroidReadError(err)
	}
	if locked, err := session.IsLocked(ctx); err != nil || locked {
		return nil, err
	}
	result := make([][]runner.Element, len(nodes))
	for i, group := range nodes {
		for _, n := range group {
			result[i] = append(result[i], runner.Element{Ref: n.ResourceID, Text: n.Text, Visible: n.Visible})
		}
	}
	return result, nil
}

// ReadAssertion keeps the hierarchy local to this call, including every retry.
func (session androidSession) ReadAssertion(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	elements, _, err := session.readAssertionFrame(ctx, android.Locator{Using: target.Using, Value: target.Value}, ordinaryAssertion)
	return elements, err
}

type androidAssertionMode int

const (
	ordinaryAssertion androidAssertionMode = iota
	navigationDestination
	visibilityAssertion
)

func (session androidSession) ReadVisibleTarget(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	locator := android.Locator{Using: target.Using, Value: target.Value}
	if !android.NeedsExtendedUI(locator) {
		elements, _, err := session.readAssertionFrame(ctx, locator, visibilityAssertion)
		// The runner has already given the normal dialog reader a chance to
		// handle the prompt. Do not verify behind an unresolved surface.
		if errors.Is(err, runner.ErrSeparateObservation) {
			return nil, runner.ErrUIUnavailable
		}
		return elements, err
	}
	if err := session.prepareLocator(ctx, locator); err != nil {
		return nil, mapAndroidReadError(err)
	}
	matches, err := session.Session.FindAll(ctx, session.appID, locator)
	if err != nil {
		return nil, mapAndroidReadError(err)
	}
	return androidAssertionElements(android.WithinAssertionWindow(nil, matches, session.appID)), nil
}

func (session androidSession) assertionHierarchy(ctx context.Context) ([]android.Node, error) {
	nodes, err := session.Hierarchy(ctx, session.appID)
	if err != nil {
		return nil, mapAndroidReadError(err)
	}
	for _, n := range nodes {
		if n.Visible && (android.PermissionController(n.PackageName) || n.ResourceID == "android:id/parentPanel") {
			return nil, runner.ErrSeparateObservation
		}
	}
	locked, err := session.IsLocked(ctx)
	if err != nil {
		return nil, err
	}
	if locked {
		return nil, runner.ErrUIUnavailable
	}
	return nodes, nil
}

func (session androidSession) readAssertionFrame(ctx context.Context, locator android.Locator, mode androidAssertionMode) ([]runner.Element, []android.Node, error) {
	if android.NeedsExtendedUI(locator) {
		return nil, nil, runner.ErrSeparateObservation
	}
	nodes, err := session.assertionHierarchy(ctx)
	if err != nil {
		return nil, nil, err
	}
	matches, err := android.Match(nodes, session.appID, locator)
	if err != nil {
		return nil, nil, mapAndroidReadError(err)
	}
	if len(matches) == 0 {
		if label := android.SelectedFlutterTabCaption(nodes, session.appID, locator); label != "" {
			return []runner.Element{{Text: label, Visible: true}}, nodes, nil
		}
	}
	switch mode {
	case navigationDestination:
		if len(matches) > 0 {
			matches = android.ExcludeUnselectedTabs(nodes, session.appID, matches)
		}
	case visibilityAssertion:
		matches = android.WithinAssertionWindow(nodes, matches, session.appID)
	}
	return androidAssertionElements(matches), nodes, nil
}

func androidAssertionElements(matches []android.Node) []runner.Element {
	result := make([]runner.Element, 0, len(matches))
	for _, n := range matches {
		result = append(result, runner.Element{Text: n.Text, Visible: n.Visible})
	}
	return result
}

func (session androidSession) Find(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	locator := android.Locator{Using: target.Using, Value: target.Value}
	if err := session.prepareLocator(ctx, locator); err != nil {
		return nil, mapAndroidReadError(err)
	}
	matches, err := session.Session.FindAll(ctx, session.appID, locator)
	if err != nil {
		return nil, mapAndroidReadError(err)
	}
	ref, err := json.Marshal(locator)
	if err != nil {
		return nil, err
	}
	var elements []runner.Element
	for _, match := range matches {
		elements = append(elements, runner.Element{Ref: string(ref), Text: match.Text, Visible: match.Visible})
	}
	return elements, nil
}

func (s androidSession) TypeText(ctx context.Context, ref, text string) error {
	var loc android.Locator
	if err := json.Unmarshal([]byte(ref), &loc); err != nil {
		return err
	}
	return mapAndroidError(s.Session.TypeText(ctx, s.appID, loc, text))
}

func (session androidSession) Tap(ctx context.Context, ref string) error {
	var locator android.Locator
	if err := json.Unmarshal([]byte(ref), &locator); err != nil {
		return err
	}
	if err := session.prepareLocator(ctx, locator); err != nil {
		return mapAndroidError(err)
	}
	return mapAndroidError(session.TapTarget(ctx, session.appID, locator))
}
func (session androidSession) TapWithFocusReceipt(ctx context.Context, ref string, after protocol.Locator) (func(context.Context) bool, error) {
	var target android.Locator
	if err := json.Unmarshal([]byte(ref), &target); err != nil {
		return nil, err
	}
	if err := session.prepareLocator(ctx, target); err != nil {
		return nil, mapAndroidError(err)
	}
	observe, err := session.Session.TapWithFocusReceipt(ctx, session.appID, target, android.Locator{Using: after.Using, Value: after.Value})
	return observe, mapAndroidError(err)
}

func (session androidSession) Screenshot(ctx context.Context) ([]byte, error) {
	image, err := session.Session.Screenshot(ctx, session.appID)
	return image, mapAndroidError(err)
}

func (s *androidSession) DocumentViewport(ctx context.Context, startText, endText string) (runner.DocumentViewport, error) {
	frame, err := s.Session.DocumentViewport(ctx, s.appID, startText, endText)
	return runner.DocumentViewport{ScreenSize: frame.ScreenSize, Area: frame.Area, Identity: frame.Identity, AtStart: frame.AtStart, AtEnd: frame.AtEnd}, mapAndroidReadError(err)
}

func (s *androidSession) ScrollDocument(ctx context.Context, area image.Rectangle, forward bool) error {
	return mapAndroidError(s.Session.ScrollDocument(ctx, s.appID, area, forward))
}

func (session *androidSession) Reactivate(ctx context.Context) (*runner.AppReactivation, error) {
	screen, err := session.Session.ScreenPower(ctx)
	if err != nil {
		return nil, mapAndroidError(err)
	}
	if screen.Lock != "unlocked" || screen.Display != "on" {
		return nil, errors.New("Android screen must be on and unlocked before reactivation")
	}
	before := session.ObserveAppProcess(ctx, session.appID)
	launchState, err := session.Session.LaunchWithState(ctx, session.appID)
	if err != nil {
		return nil, mapAndroidError(err)
	}
	after := session.ObserveAppProcess(ctx, session.appID)
	previous := session.process
	if previous.PID == 0 {
		previous = before
	}
	observation := &runner.AppReactivation{PreviousPID: previous.PID, BeforePID: before.PID, AfterPID: after.PID, LaunchState: launchState}
	if previous.PID != 0 && after.PID != 0 && previous.PID != after.PID {
		observation.ExitReason = session.AppExitReason(ctx, session.appID, previous, after)
	}
	if after.PID != 0 {
		session.process = after
	}
	return observation, nil
}

func (s *androidSession) PrepareCase(ctx context.Context, job protocol.Job, vision bool) error {
	s.inspectDialogs = vision || job.BusinessContext != nil || job.Recovery.MaxAttempts > 0 || len(job.Recovery.Alerts) > 0
	s.runID = job.RunID
	if err := s.PrepareHelperCase(ctx, s.appID, job.RunID); err != nil {
		return mapAndroidError(err)
	}
	for _, step := range job.Steps {
		if step.Action == "typeText" || android.NeedsExtendedUI(android.Locator{Using: step.Target.Using, Value: step.Target.Value}) ||
			step.After != nil && android.NeedsExtendedUI(android.Locator{Using: step.After.Using, Value: step.After.Value}) {
			return mapAndroidError(s.EnsureHelperInstalled(ctx))
		}
	}
	return nil
}

func (s androidSession) prepareLocator(ctx context.Context, locator android.Locator) error {
	if android.NeedsExtendedUI(locator) {
		return s.StartExtendedUI(ctx, s.appID, s.runID)
	}
	return nil
}

// Give an automatic step the existing setup budget before reading or acting.
// The shared handoff checks its own evidence within its original wait window.
func (s androidSession) PrepareStep(ctx context.Context, step protocol.Step) error {
	if step.Action == "handoff" {
		return nil
	}
	if step.Action == "typeText" {
		if err := s.StartExtendedUI(ctx, s.appID, s.runID); err != nil {
			return mapAndroidError(err)
		}
	}
	for _, target := range []*protocol.Locator{&step.Target, step.After} {
		if target == nil {
			continue
		}
		if err := s.prepareLocator(ctx, android.Locator{Using: target.Using, Value: target.Value}); err != nil {
			return mapAndroidError(err)
		}
	}
	return nil
}
func (s *androidSession) Close(ctx context.Context) error { return s.CloseExtendedUI(ctx) }

type iosDriver struct {
	windowCheck string
	active      *sync.Map
	raw         ios.Driver
	managed     map[string]managedWDAConfig
	wifi        *ios.PairedWiFiInventory
	coreDisplay *ios.CoreDeviceInventory
}

func (driver iosDriver) inventory(ctx context.Context) ([]ios.Device, error) {
	if driver.wifi != nil {
		return driver.wifi.Discover(ctx)
	}
	if driver.coreDisplay != nil {
		return driver.coreDisplay.DiscoverFresh(ctx)
	}
	return ios.Discover(ctx)
}

func (driver iosDriver) SetReconnectPolicy(hold, requested []string) {
	if driver.coreDisplay != nil {
		driver.coreDisplay.SetReconnectPolicy(hold, requested)
	}
}

func (driver iosDriver) Discover(ctx context.Context) ([]protocol.Device, error) {
	list := driver.inventory
	if driver.coreDisplay != nil {
		list = driver.coreDisplay.Discover
	}
	devices, err := list(ctx)
	if err != nil {
		return nil, err
	}
	driver.raw.RouteHistory.ObserveInventory(devices)
	out := make([]protocol.Device, 0, len(devices))
	for _, device := range devices {
		out = append(out, protocol.Device{
			ID: device.HardwareHash, HardwareHash: device.HardwareHash, ConnectionID: device.UDID,
			Model: device.Model, Name: device.Name, OSVersion: device.OSVersion, Connection: device.Connection,
			DebugTransport: device.DebugTransport,
		})
	}
	return out, nil
}

func (driver iosDriver) route(ctx context.Context, report protocol.Device) (ios.Device, error) {
	if driver.windowCheck != "" {
		return driver.windowRoute(ctx, report)
	}
	devices, err := driver.inventory(ctx)
	if err != nil {
		return ios.Device{}, err
	}
	for _, device := range devices {
		if device.HardwareHash == report.HardwareHash && device.UDID == report.ConnectionID && device.Connection == "connected" {
			device.WDAOptions, err = driver.wdaOptions(device)
			if err != nil {
				return ios.Device{}, err
			}
			return driver.raw.ResolveSessionDevice(ctx, device)
		}
	}
	return ios.Device{}, runner.ErrDeviceDisconnected
}

func (driver iosDriver) Probe(ctx context.Context, report protocol.Device) error {
	device, err := driver.route(ctx, report)
	if err != nil {
		return err
	}
	if device.WDAOptions.BundleID != "" && driver.wifi == nil {
		// A route change alone does not require starting XCTest again.
		err := driver.raw.ProbeInstalledWDA(ctx, device, device.WDAOptions)
		if errors.Is(err, ios.ErrWDAPasscodeRequired) {
			return errors.Join(runner.ErrUnlockRequired, err)
		}
		return err
	}
	return driver.raw.Probe(ctx, device)
}

func (driver iosDriver) Open(ctx context.Context, report protocol.Device, appID string, launch bool) (runner.Session, error) {
	device, err := driver.route(ctx, report)
	if err != nil {
		return nil, mapIOSError(err)
	}
	process, err := driver.startWDA(ctx, device)
	if err != nil {
		return nil, mapIOSError(err)
	}
	raw, err := driver.raw.OpenSession(ctx, device, appID)
	if err != nil {
		stopWDA(process)
		return nil, mapIOSError(err)
	}
	session := driver.trackSession(device.HardwareHash, raw, process)
	if launch {
		if err := session.Launch(ctx); err != nil {
			cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = session.Close(cleanup)
			cancel()
			return nil, mapIOSError(err)
		}
	}
	return session, nil
}

func (driver iosDriver) Reopen(ctx context.Context, report protocol.Device, appID, previousSession string) (runner.Session, error) {
	device, err := driver.route(ctx, report)
	if err != nil {
		return nil, mapIOSError(err)
	}
	process, err := driver.startWDA(ctx, device)
	if err != nil {
		return nil, mapIOSError(err)
	}
	session, err := driver.raw.AttachSession(ctx, device, appID, previousSession)
	if ios.IsSessionLost(err) {
		session, err = driver.raw.OpenSession(ctx, device, appID)
	}
	if err != nil {
		stopWDA(process)
		return nil, mapIOSError(err)
	}
	return driver.trackSession(device.HardwareHash, session, process), nil
}

func (d iosDriver) trackSession(hash string, s *ios.Session, process *ios.WDAProcess) iosSession {
	release := func() {}
	if d.active != nil {
		d.active.Store(hash, s)
		release = func() { d.active.CompareAndDelete(hash, s) }
	}
	return iosSession{Session: s, process: process, release: release, document: &ios.DocumentScroller{Session: s}}
}

type iosSession struct {
	document *ios.DocumentScroller
	release  func()
	*ios.Session
	process *ios.WDAProcess
}

func (session iosSession) Close(ctx context.Context) error {
	if session.release != nil {
		session.release()
	}
	sessionErr := session.Session.Close(ctx)
	if session.process == nil {
		return sessionErr
	}
	cleanup, stop := context.WithTimeout(context.Background(), 6*time.Second)
	defer stop()
	return errors.Join(sessionErr, session.process.Close(cleanup))
}

func mapIOSError(err error) error {
	if errors.Is(err, ios.ErrWDABridgeMissing) {
		// net/http wraps a missing signed helper channel in a URL error. It
		// requires operator action, not another timed transport attempt.
		return ios.ErrWDABridgeMissing
	}
	var unavailable interface{ WDARecoveryReason() string }
	if errors.As(err, &unavailable) || ios.IsSessionLost(err) || errors.Is(err, ios.ErrEndpointUnavailable) {
		return errors.Join(runner.ErrSessionLost, err)
	}
	// A severed WDA transport can lose the acknowledgement for a completed
	// tap. Preserve its checkpoint. A slow response alone does not prove loss.
	if errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) ||
		errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ENETUNREACH) || errors.Is(err, syscall.EHOSTUNREACH) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return errors.Join(runner.ErrDeviceDisconnected, err)
	}
	return err
}

func (session iosSession) SessionID() string { return session.ID }

// An alert or element can disappear while WDA is reading its attributes.
func mapIOSReadError(err error) error {
	var cmd *ios.CommandError
	if errors.As(err, &cmd) && (cmd.Code == "no such alert" || cmd.Code == "no such element" || cmd.Code == "stale element reference") {
		return errors.Join(runner.ErrUIUnavailable, err)
	}
	return mapIOSError(err)
}

func (session iosSession) IsLocked(ctx context.Context) (bool, error) {
	locked, err := session.Session.IsLocked(ctx)
	return locked, mapIOSError(err)
}

func (session iosSession) Foreground(ctx context.Context) (string, error) {
	app, err := session.Session.Foreground(ctx)
	return app, mapIOSError(err)
}

func (session iosSession) CurrentAlert(ctx context.Context) (*runner.Alert, error) {
	alert, err := session.Session.Alert(ctx)
	if alert == nil || err != nil {
		return nil, mapIOSReadError(err)
	}
	return &runner.Alert{Text: alert.Text, Buttons: alert.Buttons, ContainsTarget: session.alertContainsTarget}, nil
}

func (session iosSession) alertContainsTarget(ctx context.Context, target protocol.Locator, expected *string) (bool, error) {
	matches, err := session.Find(ctx, target)
	if err != nil || len(matches) != 1 || (expected != nil && matches[0].Text != *expected) {
		return false, err
	}
	root, err := session.FindUnique(ctx, "class name", "XCUIElementTypeAlert")
	if err != nil || root == "" {
		return false, mapIOSReadError(err)
	}
	if matches[0].Ref == root {
		return true, nil
	}
	refs, err := session.FindAll(ctx, "-ios class chain", "**/XCUIElementTypeAlert/**/*")
	return slices.Contains(refs, matches[0].Ref), mapIOSReadError(err)
}

func (session iosSession) OwnsSystemPrompt(ctx context.Context) (bool, error) {
	app, err := session.Foreground(ctx)
	if err != nil {
		return false, err
	}
	switch app {
	case "com.apple.springboard", "com.apple.Preferences":
		state, err := session.AppState(ctx)
		return state == 4, mapIOSError(err)
	default:
		return false, nil
	}
}

func (session iosSession) PressAlertButton(ctx context.Context, label, expectedText string) error {
	return mapIOSError(session.Session.ClickAlert(ctx, label, expectedText))
}

func (session iosSession) Reactivate(ctx context.Context) (*runner.AppReactivation, error) {
	locked, err := session.Session.IsLocked(ctx)
	if err != nil {
		return nil, mapIOSError(err)
	}
	if locked {
		return nil, errors.New("iPhone must be unlocked before reactivation")
	}
	state, err := session.Session.AppState(ctx)
	if err != nil {
		return nil, mapIOSError(err)
	}
	if state < 2 {
		return nil, errors.New("the expected iPhone app is no longer running")
	}
	return nil, mapIOSError(session.Session.Activate(ctx))
}

func (session iosSession) TypeText(ctx context.Context, ref, text string) error {
	return mapIOSError(session.Session.TypeText(ctx, ref, text))
}

func (session iosSession) Tap(ctx context.Context, ref string) error {
	return mapIOSError(session.Session.Tap(ctx, ref))
}

// The existing verified-tap hook also accepts a nil focus observer. XCTest
// checks the ordinary postcondition after the single tap.
func (session iosSession) TapWithFocusReceipt(ctx context.Context, ref string, _ protocol.Locator) (func(context.Context) bool, error) {
	return nil, mapIOSError(session.Session.TapButton(ctx, ref))
}

func (session iosSession) Find(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	return session.find(ctx, target, false)
}

func (session iosSession) find(ctx context.Context, target protocol.Locator, verifyVisibility bool) ([]runner.Element, error) {
	refs, err := session.FindAll(ctx, target.Using, target.Value)
	if err != nil {
		return nil, mapIOSReadError(err)
	}
	var elements []runner.Element
	for _, ref := range refs {
		visible, err := session.Displayed(ctx, ref)
		if err != nil {
			return nil, mapIOSReadError(err)
		}
		if !visible && verifyVisibility && len(refs) == 1 {
			visible, err = session.ConfirmElementVisibility(ctx, ref)
			if err != nil {
				return nil, mapIOSReadError(err)
			}
			if visible {
				current, err := session.FindUnique(ctx, target.Using, target.Value)
				if err != nil {
					return nil, mapIOSReadError(err)
				}
				visible = current == ref
			}
		}
		if visible {
			text, err := session.Text(ctx, ref)
			if err != nil {
				return nil, mapIOSReadError(err)
			}
			elements = append(elements, runner.Element{Ref: ref, Text: text, Visible: true})
		}
	}
	return elements, nil
}

// Empty WDA matches can also mean that XCTest exposes only the app window.
// Probe for one visible control when a missing target would otherwise fail.
func (session iosSession) CheckReadablePage(ctx context.Context) error {
	// A labelled custom accessibility element can carry content as well.
	const content = `visible == 1 AND (type IN {"XCUIElementTypeStaticText","XCUIElementTypeButton","XCUIElementTypeLink",` +
		`"XCUIElementTypeTextField","XCUIElementTypeSecureTextField","XCUIElementTypeTextView","XCUIElementTypeSearchField",` +
		`"XCUIElementTypeSwitch","XCUIElementTypeSlider","XCUIElementTypePicker","XCUIElementTypeImage",` +
		`"XCUIElementTypeProgressIndicator","XCUIElementTypeActivityIndicator"} OR ` +
		`(type IN {"XCUIElementTypeCell","XCUIElementTypeOther"} AND label != nil AND label != ""))`
	ref, err := session.Session.Find(ctx, "-ios predicate string", content)
	if err != nil {
		return mapIOSReadError(err)
	}
	if ref == "" {
		return runner.ErrPageContentUnavailable
	}
	return nil
}

func (session iosSession) Screenshot(ctx context.Context) ([]byte, error) {
	image, err := session.Session.Screenshot(ctx)
	if err != nil {
		return nil, mapIOSError(err)
	}
	return base64.StdEncoding.DecodeString(image)
}

func (s *androidSession) CurrentAlert(ctx context.Context) (*runner.Alert, error) {
	return s.currentAlert(ctx, s.inspectDialogs)
}

func (s *androidSession) HandoffAlert(ctx context.Context) (*runner.Alert, error) {
	return s.currentAlert(ctx, true)
}

func (s *androidSession) currentAlert(ctx context.Context, inspectApp bool) (*runner.Alert, error) {
	dialog, err := s.CurrentDialog(ctx, s.appID, inspectApp)
	if dialog == nil || err != nil {
		return nil, mapAndroidReadError(err)
	}
	alert := &runner.Alert{Text: dialog.Text, ContainsTarget: func(ctx context.Context, target protocol.Locator, expected *string) (bool, error) {
		locator := android.Locator{Using: target.Using, Value: target.Value}
		if err := s.prepareLocator(ctx, locator); err != nil {
			return false, mapAndroidReadError(err)
		}
		matches, err := s.Session.FindAll(ctx, dialog.Owner, locator)
		if err != nil || len(matches) != 1 || (expected != nil && matches[0].Text != *expected) {
			return false, mapAndroidReadError(err)
		}
		return dialog.Contains(matches[0]), nil
	}}
	if android.PermissionController(dialog.Owner) {
		alert.Kind = "permission"
	} else if dialog.Passive {
		alert.Kind = "passive"
	}
	for _, b := range dialog.Buttons {
		alert.Buttons = append(alert.Buttons, b.Text)
	}
	return alert, nil
}

func (s *androidSession) OwnsSystemPrompt(ctx context.Context) (bool, error) {
	return s.Session.OwnsPermissionPrompt(ctx, s.appID)
}

func (s *androidSession) PressAlertButton(ctx context.Context, label, expected string) error {
	dialog, err := s.CurrentDialog(ctx, s.appID, true)
	if err != nil {
		return mapAndroidError(err)
	}
	if expected == "" || dialog == nil || dialog.Text != expected {
		return android.ErrLocator
	}
	if android.PermissionController(dialog.Owner) {
		return &runner.HumanChallenge{Kind: "permission"}
	}
	var labels []string
	for _, button := range dialog.Buttons {
		labels = append(labels, button.Text)
	}
	if kind := protocol.HumanPromptKind("", dialog.Text, labels); kind != "" {
		return &runner.HumanChallenge{Kind: kind}
	}
	var button *android.Node
	for i := range dialog.Buttons {
		if dialog.Buttons[i].Text == label {
			if button != nil {
				return android.ErrLocator
			}
			button = &dialog.Buttons[i]
		}
	}
	if button == nil {
		return android.ErrLocator
	}
	return mapAndroidError(s.Session.Tap(ctx, dialog.Owner, button.Bounds))
}

// A dedicated goal runner uses the installed Android CLI. A fixed case can
// still request its own helper via PrepareCase.
type goalDriver struct{ androidDriver }

func (goalDriver) PreparationKey(protocol.Device) string { return "" }

func (s *androidSession) GoalSurface() *android.GoalSurface {
	return &android.GoalSurface{Session: s.Session, App: s.appID}
}
