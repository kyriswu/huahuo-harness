package ios

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
)

type InstalledBuild struct {
	Name    string
	Version string
	Build   string
}

var (
	installedBundleID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{1,199}$`)
	testFlightInvite  = regexp.MustCompile(`^https://testflight\.apple\.com/join/[a-z0-9]+/?$`)
)

func validTestFlightInvite(invite string) bool {
	return len(invite) <= 4096 && strings.IndexFunc(invite, func(r rune) bool { return r > unicode.MaxASCII }) == -1 &&
		testFlightInvite.MatchString(strings.ToLower(invite))
}

// ReadInstalledBuild reads the exact installed bundle's marketing version and
// build number. A nil result means this bundle is absent from valid inventory.
func ReadInstalledBuild(ctx context.Context, device Device, bundleID string) (*InstalledBuild, error) {
	return readInstalledBuild(ctx, device, bundleID, runBuildCoreDevice)
}

func readInstalledBuild(ctx context.Context, device Device, bundleID string, run runCommand) (*InstalledBuild, error) {
	if !isConnectedDevice(device) || !installedBundleID.MatchString(bundleID) {
		return nil, errors.New("iOS app inventory requires the verified device and bundle ID")
	}
	if legacyVersion(device.OSVersion) {
		return legacyApps(ctx, device, bundleID)
	}
	output, err := coreDeviceJSON(ctx, run, "device", "info", "apps", "--device", device.UDID, "--include-all-apps", "--bundle-id", bundleID)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if temporaryBuildInventoryFailure(output, err) {
			return nil, errBuildInventoryTemporary
		}
		return nil, errBuildInventory
	}
	var report struct {
		Info   struct{ Outcome string }
		Result struct {
			Apps []struct {
				Name             string
				BundleIdentifier string
				Version          string
				BundleVersion    string
			}
		}
	}
	if err := json.Unmarshal(output, &report); err != nil || report.Info.Outcome != "success" || report.Result.Apps == nil {
		return nil, errBuildInventory
	}
	var result *InstalledBuild
	for _, app := range report.Result.Apps {
		if app.BundleIdentifier == "" {
			return nil, errBuildInventory
		}
		if app.BundleIdentifier != bundleID {
			continue
		}
		if result != nil || !versionString(app.Version) || !versionString(app.BundleVersion) {
			return nil, errBuildInventory
		}
		result = &InstalledBuild{Name: app.Name, Version: app.Version, Build: app.BundleVersion}
	}
	return result, nil
}

func versionString(value string) bool {
	return value != "" && len(value) <= 128 && strings.IndexFunc(value, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r)
	}) == -1
}

// OpenTestFlight opens an official invitation on an already-verified device.
// Callers checkpoint the handoff and authorize it before this one-time command.
func OpenTestFlight(ctx context.Context, device Device, invite string) error {
	return openTestFlight(ctx, device, invite, runBuildCoreDevice)
}

func openTestFlight(ctx context.Context, device Device, invite string, run runCommand) error {
	if !isConnectedDevice(device) || !validTestFlightInvite(invite) {
		return errors.New("TestFlight requires a verified iOS device and an official HTTPS invitation")
	}
	if legacyVersion(device.OSVersion) {
		return errors.New("请在这台 iPhone 手动打开任务中的 TestFlight 邀请，随后自动核对安装版本。")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := run(ctx, "xcrun", "devicectl", "device", "process", "openURL", "--device", device.UDID, invite, "--quiet", "--timeout", "8"); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("CoreDevice could not open the TestFlight invitation on the selected iPhone")
	}
	return nil
}
