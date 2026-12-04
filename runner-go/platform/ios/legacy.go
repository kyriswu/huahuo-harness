package ios

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// go-ios v1.3.2 supplies the pre-CoreDevice lockdown/XCTest protocol. It is
// selected only for iOS 15/16; no device or Xcode upgrade is part of setup.
var errNotLegacyIOS = errors.New("not an iOS 15/16 device")

func legacyVersion(version string) bool {
	if !appleOSVersion.MatchString(version) {
		return false
	}
	major, _ := strconv.Atoi(strings.Split(version, ".")[0])
	return major == 15 || major == 16
}

// UsesLegacyProtocol distinguishes the supported pre-CoreDevice systems.
func UsesLegacyProtocol(version string) bool { return legacyVersion(version) }

// LegacyToolAvailable detects the existing bundled or explicitly selected tool.
func LegacyToolAvailable() bool { return legacyTool() != "" }

func legacyTool() string {
	if path := os.Getenv("HARNESS_IOS_LEGACY_TOOL"); path != "" {
		if filepath.IsAbs(path) {
			return path
		}
		return ""
	}
	if exe, err := os.Executable(); err == nil && filepath.Base(filepath.Dir(exe)) == "MacOS" {
		path := filepath.Join(filepath.Dir(filepath.Dir(exe)), "Resources", "bin", "ios")
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			return path
		}
	}
	path, _ := exec.LookPath("ios")
	return path
}

// Bound subprocess output and time. Never put device values or pairing records
// into diagnostics. Every device command carries an explicit physical UDID.
type legacyOutput struct {
	bytes.Buffer
	limit int
}

func (w *legacyOutput) Write(p []byte) (int, error) {
	if len(p) > w.limit-w.Len() {
		return 0, errors.New("legacy iOS output exceeds limit")
	}
	return w.Buffer.Write(p)
}

func runLegacy(ctx context.Context, args ...string) ([]byte, error) {
	path := legacyTool()
	if path == "" {
		return nil, errors.New("iOS 15/16 需要 Runner 随附的 go-ios 工具，请更新 Runner 或配置 HARNESS_IOS_LEGACY_TOOL；保留手机原系统。")
	}
	timeout := 8 * time.Second
	if len(args) > 0 && args[0] == "install" {
		timeout = 2 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = legacyEnvironment()
	cmd.WaitDelay = time.Second
	out := &legacyOutput{limit: 4 << 20}
	cmd.Stdout = out
	cmd.Stderr = &legacyOutput{limit: 32 << 10}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("iOS 旧协议请求失败，请核对这台手机的连接、信任和开发者镜像。")
	}
	return out.Bytes(), nil
}

func legacyEnvironment() []string {
	env := []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin"}
	for _, key := range []string{"HOME", "TMPDIR", "LANG", "LC_ALL"} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

func legacyUDIDs(raw []byte) ([]string, error) {
	var list struct {
		DeviceList []string `json:"deviceList"`
	}
	if json.Unmarshal(raw, &list) != nil || list.DeviceList == nil || len(list.DeviceList) > 128 {
		return nil, errors.New("invalid legacy iOS inventory")
	}
	seen := map[string]bool{}
	var ids []string
	for _, id := range list.DeviceList {
		if muxUDID(id) == "" {
			return nil, errors.New("invalid legacy iPhone identity")
		}
		if !seen[strings.ToLower(id)] {
			ids = append(ids, id)
			seen[strings.ToLower(id)] = true
		}
	}
	return ids, nil
}

func legacyDevice(expected string, raw []byte) (Device, error) {
	var info struct{ UniqueDeviceID, ProductType, ProductVersion, DeviceName string }
	if json.Unmarshal(raw, &info) != nil || muxUDID(expected) == "" || !strings.EqualFold(info.UniqueDeviceID, expected) ||
		!physicalProduct.MatchString(info.ProductType) || !appleOSVersion.MatchString(info.ProductVersion) ||
		len(info.DeviceName) > 256 || strings.IndexFunc(info.DeviceName, unicode.IsControl) >= 0 {
		return Device{}, errors.New("legacy iPhone identity could not be verified")
	}
	if !legacyVersion(info.ProductVersion) {
		return Device{}, errNotLegacyIOS
	}
	return Device{UDID: expected, HardwareHash: HardwareHash(expected), Name: info.DeviceName,
		Model: info.ProductType, OSVersion: info.ProductVersion, Connection: Connected}, nil
}

func discoverLegacy(ctx context.Context, run func(context.Context, ...string) ([]byte, error)) ([]Device, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	raw, err := run(ctx, "list")
	if err != nil {
		return nil, err
	}
	ids, err := legacyUDIDs(raw)
	if err != nil {
		return nil, err
	}
	var devices []Device
	for _, id := range ids {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		raw, err := run(ctx, "lockdown", "get", "--udid="+id)
		trusted := err == nil
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err != nil {
			raw, err = run(ctx, "info", "--udid="+id)
		}
		if err != nil {
			continue
		}
		d, err := legacyDevice(id, raw)
		if errors.Is(err, errNotLegacyIOS) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !trusted {
			d.Connection = Unauthorized
		}
		devices = append(devices, d)
	}
	return devices, ctx.Err()
}

func withLegacyDevices(ctx context.Context, core []Device, coreErr error) ([]Device, error) {
	if legacyTool() == "" {
		return core, coreErr
	}
	return withLegacyInventory(ctx, core, coreErr, readMuxTransports, runLegacy, legacyMuxRoute)
}

func withLegacyInventory(ctx context.Context, core []Device, coreErr error,
	hints func(context.Context) (muxTransports, error), run func(context.Context, ...string) ([]byte, error),
	routeFor func(context.Context, string, string) (legacyMuxDevice, error)) ([]Device, error) {
	if coreErr == nil {
		transports, err := hints(ctx)
		if err == nil && !needsLegacyInventory(core, transports) {
			return core, nil
		}
	}
	knownModern := map[string]bool{}
	for _, d := range core {
		major, _ := strconv.Atoi(strings.Split(d.OSVersion, ".")[0])
		if major >= 17 {
			knownModern[strings.ToLower(d.UDID)] = true
		}
	}
	legacy, err := discoverLegacy(ctx, func(ctx context.Context, args ...string) ([]byte, error) {
		raw, err := run(ctx, args...)
		if err != nil || len(args) != 1 || args[0] != "list" {
			return raw, err
		}
		ids, err := legacyUDIDs(raw)
		if err != nil {
			return nil, err
		}
		filtered := make([]string, 0, len(ids))
		for _, id := range ids {
			if !knownModern[strings.ToLower(id)] {
				filtered = append(filtered, id)
			}
		}
		return json.Marshal(map[string][]string{"deviceList": filtered})
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if coreErr == nil && len(core) > 0 {
			log.Printf("iOS 15/16 inventory unavailable; keeping verified CoreDevice inventory: %v", err)
			return core, nil
		}
		return nil, err
	}
	for _, d := range legacy {
		route, err := routeFor(ctx, d.UDID, "current")
		if err != nil {
			continue
		}
		d.DebugTransport = route.kind
		found := false
		for i := range core {
			if strings.EqualFold(core[i].UDID, d.UDID) {
				core[i] = d
				found = true
				break
			}
		}
		if !found {
			core = append(core, d)
		}
	}
	if len(legacy) > 0 {
		return core, nil
	}
	return core, coreErr
}

// A Mac with only modern phones must not depend on the optional legacy helper.
func needsLegacyInventory(core []Device, transports muxTransports) bool {
	known := map[string]bool{}
	for _, d := range core {
		major, err := strconv.Atoi(strings.Split(d.OSVersion, ".")[0])
		if err == nil && major >= 17 {
			known[strings.ToLower(d.UDID)] = true
		}
	}
	for route := range transports {
		if !known[route.udid] {
			return true
		}
	}
	return false
}

func readLegacyDevice(ctx context.Context, udid string) (Device, error) {
	if muxUDID(udid) == "" {
		return Device{}, errors.New("invalid iPhone identity")
	}
	raw, err := runLegacy(ctx, "lockdown", "get", "--udid="+udid)
	if err != nil {
		return Device{}, err
	}
	return legacyDevice(udid, raw)
}

func legacyApps(ctx context.Context, device Device, bundleID string) (*InstalledBuild, error) {
	if !isConnectedDevice(device) || !installedBundleID.MatchString(bundleID) {
		return nil, errBuildInventory
	}
	if _, err := readLegacyDevice(ctx, device.UDID); err != nil {
		return nil, err
	}
	raw, err := runLegacy(ctx, "apps", "--all", "--udid="+device.UDID)
	if err != nil {
		return nil, errBuildInventoryTemporary
	}
	var apps []struct{ CFBundleIdentifier, CFBundleName, CFBundleDisplayName, CFBundleShortVersionString, CFBundleVersion string }
	if json.Unmarshal(raw, &apps) != nil || apps == nil {
		return nil, errBuildInventory
	}
	var result *InstalledBuild
	for _, app := range apps {
		if app.CFBundleIdentifier == "" {
			return nil, errBuildInventory
		}
		if app.CFBundleIdentifier != bundleID {
			continue
		}
		if result != nil || !versionString(app.CFBundleShortVersionString) || !versionString(app.CFBundleVersion) {
			return nil, errBuildInventory
		}
		result = &InstalledBuild{Name: first(app.CFBundleDisplayName, app.CFBundleName), Version: app.CFBundleShortVersionString, Build: app.CFBundleVersion}
	}
	return result, nil
}

func legacyMissingWDA(ctx context.Context, device Device, bundle string) error {
	app, err := legacyApps(ctx, device, bundle)
	if err != nil {
		return err
	}
	if app == nil {
		return ErrWDAAbsent
	}
	return nil
}

func legacyWindowRoute(ctx context.Context, udid, requested string) (Device, error) {
	d, err := readLegacyDevice(ctx, udid)
	if err != nil {
		return Device{}, err
	}
	route, err := legacyMuxRoute(ctx, udid, requested)
	if err != nil {
		return Device{}, err
	}
	d.DebugTransport, d.windowTransport = route.kind, route.kind
	if route.kind == "usb" {
		d.windowTransport = "wired"
	} else {
		d.windowTransport = "wifi"
	}
	// This is an internal HTTP origin. The client always dials usbmuxd by UDID;
	// no host port is opened or trusted as a phone identity.
	d.WDAEndpoint = "http://127.0.0.1:8100"
	return d, nil
}

func legacyError(err error) error {
	return fmt.Errorf("iOS 15/16 接入失败（保留当前系统）：%w", err)
}
