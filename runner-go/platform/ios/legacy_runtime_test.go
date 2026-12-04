package ios

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func legacyRuntimeTool(t *testing.T, info []byte, apps string) string {
	t.Helper()
	dir := t.TempDir()
	for name, raw := range map[string][]byte{"info.json": info, "apps.json": []byte(apps)} {
		if err := os.WriteFile(filepath.Join(dir, name), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "ios")
	script := `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "${0%/*}/commands"
case "$1" in
lockdown)
  test "$#" -eq 3 && test "$2" = get && test "$3" = --udid=` + legacyFixtureUDID + ` || exit 91
  cat "${0%/*}/info.json";;
apps)
  test "$#" -eq 3 && test "$2" = --all && test "$3" = --udid=` + legacyFixtureUDID + ` || exit 92
  cat "${0%/*}/apps.json";;
*) exit 93;;
esac
`
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HARNESS_IOS_LEGACY_TOOL", path)
	return dir
}

func legacyRuntimeDevice() Device {
	return Device{UDID: legacyFixtureUDID, HardwareHash: HardwareHash(legacyFixtureUDID), Connection: Connected, OSVersion: "16.0"}
}

func TestLegacyInstalledBuildUsesTrustedExactDeviceAndBundle(t *testing.T) {
	const apps = `[{"CFBundleIdentifier":"com.example.other","CFBundleShortVersionString":"9.0","CFBundleVersion":"900"},` +
		`{"CFBundleIdentifier":"com.example.harness","CFBundleName":"Harness","CFBundleDisplayName":"Installed app fixture","CFBundleShortVersionString":"1.4.2","CFBundleVersion":"42"}]`
	for _, version := range []string{"15.8.4", "16.0"} {
		t.Run(version, func(t *testing.T) {
			dir := legacyRuntimeTool(t, legacyInfoFixture(t, legacyFixtureUDID, version), apps)
			device := legacyRuntimeDevice()
			device.OSVersion = version
			build, err := ReadInstalledBuild(t.Context(), device, fixtureApp)
			if err != nil || build == nil || *build != (InstalledBuild{Name: "Installed app fixture", Version: "1.4.2", Build: "42"}) {
				t.Fatalf("legacy inventory did not return this installed bundle: %+v, %v", build, err)
			}
			commands, err := os.ReadFile(filepath.Join(dir, "commands"))
			want := "lockdown get --udid=" + legacyFixtureUDID + "\napps --all --udid=" + legacyFixtureUDID + "\n"
			if err != nil || string(commands) != want {
				t.Fatalf("read must verify the same UDID before reading apps: %q, %v", commands, err)
			}
		})
	}
}

func TestLegacyInstalledBuildDistinguishesMissingFromInvalidInventory(t *testing.T) {
	const target = `{"CFBundleIdentifier":"com.example.harness","CFBundleShortVersionString":"1.0","CFBundleVersion":"42"}`
	for _, tc := range []struct {
		name, apps string
		wantErr    bool
	}{
		{"empty valid list", `[]`, false},
		{"other valid bundle", `[{"CFBundleIdentifier":"com.example.other","CFBundleShortVersionString":"1.0","CFBundleVersion":"1"}]`, false},
		{"malformed JSON", `not-json-private-fixture`, true}, {"null inventory", `null`, true},
		{"wrong inventory shape", `{}`, true}, {"duplicate target", `[` + target + `,` + target + `]`, true},
		{"missing app identity", `[{"CFBundleName":"unidentified"}]`, true},
		{"invalid app version", `[{"CFBundleIdentifier":"com.example.harness","CFBundleShortVersionString":"","CFBundleVersion":"42"}]`, true},
		{"invalid app build", `[{"CFBundleIdentifier":"com.example.harness","CFBundleShortVersionString":"1.0","CFBundleVersion":"4 2"}]`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			legacyRuntimeTool(t, legacyInfoFixture(t, legacyFixtureUDID, "16.0"), tc.apps)
			build, err := legacyApps(t.Context(), legacyRuntimeDevice(), fixtureApp)
			if (err != nil) != tc.wantErr || build != nil || err != nil && strings.Contains(err.Error(), "private-fixture") {
				t.Fatalf("must distinguish absent bundle from invalid evidence without exposing raw output: %+v, %v", build, err)
			}
		})
	}
}

func TestLegacyInstalledBuildRejectsIdentityChangesAndUntrustedDevice(t *testing.T) {
	dir := legacyRuntimeTool(t, legacyInfoFixture(t, "00008020-001A2C881108003E", "16.0"), `[]`)
	if build, err := ReadInstalledBuild(t.Context(), legacyRuntimeDevice(), fixtureApp); err == nil || build != nil {
		t.Fatalf("mismatched live identity must not read apps: %+v, %v", build, err)
	}
	commands, err := os.ReadFile(filepath.Join(dir, "commands"))
	if err != nil || strings.Contains(string(commands), "apps") {
		t.Fatalf("app inventory was queried before verifying phone identity: %q, %v", commands, err)
	}
	if err := os.Remove(filepath.Join(dir, "commands")); err != nil {
		t.Fatal(err)
	}
	device := legacyRuntimeDevice()
	device.Connection = Unauthorized
	if build, err := ReadInstalledBuild(t.Context(), device, fixtureApp); err == nil || build != nil {
		t.Fatalf("unauthorized device must not read apps: %+v, %v", build, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "commands")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("untrusted device must be rejected without a subprocess: %v", err)
	}
}

func TestLegacyWDAArgumentsPinIdentityAndDeviceLoopback(t *testing.T) {
	device := legacyRuntimeDevice()
	options := WDALaunchOptions{BundleID: fixtureInstalledWDA}
	want := []string{"runwda", "--udid=" + device.UDID, "--bundleid=" + fixtureInstalledWDA,
		"--testrunnerbundleid=" + fixtureInstalledWDA, "--xctestconfig=WebDriverAgentRunner.xctest", "--env=USE_IP=127.0.0.1", "--env=USE_PORT=8100", "--env=HARNESS_PAIRED_WDA=1",
		"--env=WDA_PRODUCT_BUNDLE_IDENTIFIER=" + strings.TrimSuffix(fixtureInstalledWDA, ".xctrunner")}
	if got := legacyWDAArgs(device, options); !reflect.DeepEqual(got, want) {
		t.Fatalf("legacy XCTest must use the selected phone, installed signed runner and device loopback: %v", got)
	}
}

func TestLegacyConnectionRejectsManualWDAAndUsesPrivateMuxTransport(t *testing.T) {
	device := legacyRuntimeDevice()
	for _, key := range []string{device.UDID, device.HardwareHash} {
		driver := Driver{Endpoints: map[string]string{key: "http://127.0.0.1:18100"}}
		if session, err := driver.connection(device); err == nil || session != nil {
			t.Fatalf("legacy device must reject an arbitrary configured WDA socket: %+v, %v", session, err)
		}
	}
	for _, transport := range []string{"wired", "wifi"} {
		device.windowTransport = transport
		device.WDAEndpoint = "http://127.0.0.1:8100"
		session, err := (Driver{}).connection(device)
		if err != nil || session == nil {
			t.Fatal(err)
		}
		roundTripper, ok := session.client.Transport.(*pairedWDATransport)
		if !ok || roundTripper.usb == wdaHTTPTransport || !roundTripper.usb.DisableKeepAlives || roundTripper.requested != transport || session.windowRoute == nil ||
			session.windowRoute.UDID != device.UDID || session.windowRoute.windowTransport != transport ||
			session.client.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
			t.Fatalf("legacy session lost its pinned UDID/transport boundary: %+v", session)
		}
		roundTripper.CloseIdleConnections()
	}
}

func TestLegacyWDAStartupTimeoutCleansItsProcessAndReservation(t *testing.T) {
	legacyRuntimeTool(t, legacyInfoFixture(t, legacyFixtureUDID, "16.0"), `[{"CFBundleIdentifier":"`+fixtureInstalledWDA+`","CFBundleShortVersionString":"1.0","CFBundleVersion":"1"}]`)
	device := legacyRuntimeDevice()
	driver := Driver{transport: testTransport(func(r *http.Request) (*http.Response, error) {
		return nil, errors.New("WDA fixture is not listening")
	})}
	var started *exec.Cmd
	command := func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		if !reflect.DeepEqual(args, legacyWDAArgs(device, WDALaunchOptions{BundleID: fixtureInstalledWDA})) {
			t.Fatal(args)
		}
		started = exec.CommandContext(ctx, "/bin/sleep", "60")
		return started
	}
	process, err := driver.startLegacyWDA(t.Context(), device, WDALaunchOptions{BundleID: fixtureInstalledWDA, Timeout: 100 * time.Millisecond}, command)
	if process != nil || !errors.Is(err, context.DeadlineExceeded) || started == nil || started.ProcessState == nil {
		t.Fatalf("startup deadline must return after the owned process has been reaped: process=%+v command=%+v error=%v", process, started, err)
	}
	if _, reserved := managedWDA.Load(device.HardwareHash); reserved {
		t.Fatal("failed legacy startup leaked the device's WDA reservation")
	}
	for _, value := range started.Env {
		if strings.HasPrefix(value, "HARNESS_") || strings.HasPrefix(value, "GO_IOS_") {
			t.Fatalf("external XCTest inherited a Harness credential or implicit route setting: %s", strings.SplitN(value, "=", 2)[0])
		}
	}
}

func TestLegacyWDACancelledStartupDoesNotLaunchOrReserve(t *testing.T) {
	device := legacyRuntimeDevice()
	driver := Driver{transport: testTransport(func(r *http.Request) (*http.Response, error) {
		return nil, r.Context().Err()
	})}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	process, err := driver.startLegacyWDA(ctx, device, WDALaunchOptions{BundleID: fixtureInstalledWDA}, func(context.Context, string, ...string) *exec.Cmd {
		t.Fatal("cancelled startup must not create a process")
		return nil
	})
	if process != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled request was not preserved: %+v, %v", process, err)
	}
	if _, reserved := managedWDA.Load(device.HardwareHash); reserved {
		t.Fatal("cancelled legacy startup leaked the WDA reservation")
	}
}

func TestLegacyToolDoesNotInheritCredentialsOrImplicitDeviceRoutes(t *testing.T) {
	dir := legacyRuntimeTool(t, legacyInfoFixture(t, legacyFixtureUDID, "16.0"), `[]`)
	path := filepath.Join(dir, "ios")
	script, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	checks := "set -eu\n" +
		`test -z "${HARNESS_RUNNER_TOKEN+x}"` + "\n" +
		`test -z "${HARNESS_OPERATOR_TOKEN+x}"` + "\n" +
		`test -z "${GO_IOS_AGENT_HOST+x}"` + "\n" +
		`test -z "${GO_IOS_UDID+x}"` + "\n"
	if err := os.WriteFile(path, []byte(strings.Replace(string(script), "set -eu\n", checks, 1)), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HARNESS_RUNNER_TOKEN", "private-fixture-runner-token")
	t.Setenv("HARNESS_OPERATOR_TOKEN", "private-fixture-operator-token")
	t.Setenv("GO_IOS_AGENT_HOST", "untrusted-fixture-host")
	t.Setenv("GO_IOS_UDID", "00008020-001A2C881108003E")
	if _, err := runLegacy(t.Context(), "lockdown", "get", "--udid="+legacyFixtureUDID); err != nil {
		t.Fatalf("legacy subprocess inherited irrelevant credentials or implicit route: %v", err)
	}
}

func TestLegacyWDARunningCancellationReapsOwnedProcess(t *testing.T) {
	legacyRuntimeTool(t, legacyInfoFixture(t, legacyFixtureUDID, "16.0"), `[{"CFBundleIdentifier":"`+fixtureInstalledWDA+`","CFBundleShortVersionString":"1.0","CFBundleVersion":"1"}]`)
	device := legacyRuntimeDevice()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var started *exec.Cmd
	driver := Driver{transport: testTransport(func(r *http.Request) (*http.Response, error) {
		if started != nil && started.Process != nil {
			cancel()
		}
		return nil, errors.New("WDA fixture is not listening")
	})}
	command := func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		started = exec.CommandContext(ctx, "/bin/sleep", "60")
		return started
	}
	process, err := driver.startLegacyWDA(ctx, device, WDALaunchOptions{BundleID: fixtureInstalledWDA, Timeout: 2 * time.Second}, command)
	if process != nil || !errors.Is(err, context.Canceled) || started == nil || started.ProcessState == nil {
		t.Fatalf("active cancellation must reap its child before returning: %+v, %+v, %v", process, started, err)
	}
	if _, reserved := managedWDA.Load(device.HardwareHash); reserved {
		t.Fatal("active cancellation leaked the WDA reservation")
	}
}

func TestLegacyWDAEarlyExitReleasesOwnedProcess(t *testing.T) {
	legacyRuntimeTool(t, legacyInfoFixture(t, legacyFixtureUDID, "16.0"), `[{"CFBundleIdentifier":"`+fixtureInstalledWDA+`","CFBundleShortVersionString":"1.0","CFBundleVersion":"1"}]`)
	device := legacyRuntimeDevice()
	driver := Driver{transport: testTransport(func(r *http.Request) (*http.Response, error) {
		return nil, errors.New("WDA fixture is not listening")
	})}
	var started *exec.Cmd
	process, err := driver.startLegacyWDA(t.Context(), device, WDALaunchOptions{BundleID: fixtureInstalledWDA, Timeout: 2 * time.Second}, func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
		started = exec.CommandContext(ctx, "/usr/bin/true")
		return started
	})
	if process != nil || !errors.Is(err, ErrWDAStartup) || started == nil || started.ProcessState == nil {
		t.Fatalf("early exit must return a launch failure and reap the child: %+v, %+v, %v", process, started, err)
	}
	if _, reserved := managedWDA.Load(device.HardwareHash); reserved {
		t.Fatal("early process exit leaked the WDA reservation")
	}
}
