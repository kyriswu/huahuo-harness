package ios

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSelectedXcodeNeedsDeviceCtl(t *testing.T) {
	xcode := filepath.Join(t.TempDir(), "Xcode.app")
	t.Setenv("DEVELOPER_DIR", xcode)
	if CoreDeviceAvailable(context.Background()) {
		t.Fatal("missing installation advertised TestFlight support")
	}
	bin := filepath.Join(xcode, "Contents", "Developer", "usr", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "devicectl"), []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	if !CoreDeviceAvailable(context.Background()) {
		t.Fatal("selected Xcode ignored")
	}
}

func TestWirelessMetadataDoesNotDiscoverAbsentOrOtherHardware(t *testing.T) {
	var state PairedWiFiInventory
	var count atomic.Int32
	read := func(_ context.Context, d *Device) {
		count.Add(1)
		d.Model = "iPhone12,1"
		if d.UDID != fixtureUDID {
			d.Model = "AppleTV11,1"
		}
	}
	dev := fixtureDevice()
	dev.pairedAddress = netip.MustParseAddr("192.168.30.17")
	other := dev
	other.UDID, other.pairedAddress = "00008110-1234ABCD5678EF99", netip.MustParseAddr("192.168.30.18")
	ctx := context.Background()
	lookup := func(want int, ds ...Device) {
		result, err := state.identify(ctx, ds, read)
		if err != nil || len(result) != want || (want == 1 && result[0].UDID != fixtureUDID) {
			t.Fatalf("unexpected result: %v %v", result, err)
		}
	}
	lookup(1, dev, other)
	lookup(1, dev, other)
	if count.Load() != 2 {
		t.Fatal("metadata queried on every heartbeat")
	}
	dev.pairedAddress = netip.MustParseAddr("192.168.30.19")
	lookup(1, dev)
	lookup(0)
	if count.Load() != 3 || len(state.metadata) != 0 {
		t.Fatal("stale wireless inventory")
	}
}

func TestWirelessMetadataRefreshKeepsPresentPhone(t *testing.T) {
	phone := fixtureDevice()
	phone.pairedAddress = netip.MustParseAddr("192.0.2.11")
	peer := phone
	peer.UDID = "00008110-1234ABCD5678EF99"
	peer.HardwareHash, peer.pairedAddress = HardwareHash(peer.UDID), netip.MustParseAddr("192.0.2.12")
	var state PairedWiFiInventory
	discover := func(read func(context.Context, *Device)) []Device {
		t.Helper()
		devices, err := state.identify(t.Context(), []Device{phone, peer}, read)
		if err != nil || len(devices) != 2 || devices[0].UDID != phone.UDID || devices[1].UDID != peer.UDID {
			t.Fatalf("two paired phones should stay present: %v, %v", devices, err)
		}
		return devices
	}
	expirePhoneMetadata := func() {
		entry := state.metadata[phone.UDID]
		entry.checkedAt = time.Now().Add(-2 * time.Minute)
		state.metadata[phone.UDID] = entry
	}
	discover(func(_ context.Context, d *Device) {
		d.Name, d.Model, d.OSVersion = "Test phone", "iPhone12,1", "18.3"
	})

	expirePhoneMetadata()
	var attempts atomic.Int32
	timeout := func(_ context.Context, d *Device) {
		if d.UDID != phone.UDID {
			t.Errorf("fresh peer was probed: %s", d.UDID)
		}
		attempts.Add(1) // A timed-out display read returns without setting any fields.
	}
	for range 2 {
		got := discover(timeout)[0]
		if got.Name != "Test phone" || got.Model != "iPhone12,1" || got.OSVersion != "18.3" {
			t.Fatalf("lost known display metadata on the same route: %+v", got)
		}
	}
	if attempts.Load() != 1 {
		t.Fatalf("display reads across two consecutive scans: %d, want 1", attempts.Load())
	}

	expirePhoneMetadata()
	got := discover(func(_ context.Context, d *Device) {
		d.Name, d.Model, d.OSVersion = "Renamed phone", "iPhone12,1", "18.4"
	})[0]
	if got.Name != "Renamed phone" || got.OSVersion != "18.4" {
		t.Fatalf("subsequent refresh did not replace stale values: %+v", got)
	}
}

func TestWirelessMetadataCannotIdentifyAChangedOrMissingRoute(t *testing.T) {
	phone := fixtureDevice()
	phone.pairedAddress = netip.MustParseAddr("192.0.2.11")
	var state PairedWiFiInventory
	discover := func(want int, model string, listed ...Device) {
		t.Helper()
		got, err := state.identify(t.Context(), listed, func(_ context.Context, d *Device) {
			if model != "" {
				d.Model = model
			}
		})
		if err != nil || len(got) != want {
			t.Fatalf("want %d phones, got %v, %v", want, got, err)
		}
	}
	discover(1, "iPhone12,1", phone)
	phone.pairedAddress = netip.MustParseAddr("192.0.2.21")
	discover(0, "", phone) // Same device, different address.
	discover(1, "iPhone12,1", phone)
	discover(0, "")        // Removed from the system inventory.
	discover(0, "", phone) // Same device and address, but newly attached.
	discover(1, "iPhone12,1", phone)
	phone.UDID = "00008110-1234ABCD5678EF99"
	phone.HardwareHash = HardwareHash(phone.UDID)
	discover(0, "", phone) // Address reassigned to another device.
	discover(1, "iPhone12,1", phone)
	entry := state.metadata[phone.UDID]
	entry.checkedAt = time.Time{}
	state.metadata[phone.UDID] = entry
	discover(0, "AppleTV11,1", phone) // Fresh identification supersedes the cached model.
}

func TestPairedWiFiRunsExistingAppOnCorrectScopedAddress(t *testing.T) {
	device := fixtureDevice()
	device.pairedAddress = netip.MustParseAddr("fe80::1abc%en1")
	ctx := context.Background()
	active := ""
	driver := Driver{transport: testTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Hostname() != device.pairedAddress.String() || req.URL.Port() != "8100" {
			t.Fatalf("wrong wireless route %v", req.URL)
		}
		var body string
		switch req.Method + " " + req.URL.Path {
		case "GET /status":
			body = `{"value":{"ready":true,"os":{"name":"iOS"},"build":{"productBundleIdentifier":"fixture.wda"}}}`
		case "POST /session":
			active = "wireless1"
			body = `{"value":{"sessionId":"wireless1"}}`
		case "POST /session/wireless1/wda/apps/launch":
			body = `{"value":null}`
		case "GET /session/wireless1/wda/activeAppInfo":
			body = fmt.Sprintf(`{"value":{"bundleId":%q}}`, fixtureApp)
		case "DELETE /session/wireless1":
			active = ""
			body = `{"value":null}`
		default:
			t.Fatalf("unexpected command %s %s", req.Method, req.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	if err := driver.Probe(ctx, device); err != nil {
		t.Fatal(err)
	}
	session, err := driver.OpenSession(ctx, device, fixtureApp)
	if err != nil {
		t.Fatal(err)
	}
	if err := session.Launch(ctx); err != nil {
		t.Fatal(err)
	}
	if app, err := session.Foreground(ctx); err != nil || app != fixtureApp || active != "wireless1" {
		t.Fatal(app, err)
	}
	if err := session.Close(ctx); err != nil || active != "" {
		t.Fatal(err)
	}
	driver.Endpoints = map[string]string{fixtureUDID: "http://127.0.0.1:8100"}
	if err := driver.Probe(ctx, device); err == nil {
		t.Fatal("unverified loopback accepted")
	}
	driver.Endpoints[fixtureUDID] = "http://[fe80::1abc%25en2]:8100"
	if err := driver.Probe(ctx, device); err == nil {
		t.Fatal("another interface accepted")
	}
}

func TestPairedWiFiManagedBundlePinnedAtPrepareOpenAndResume(t *testing.T) {
	device := fixtureDevice()
	device.pairedAddress = netip.MustParseAddr("fe80::1abc%en1")
	device.WDAOptions.BundleID = "dev.team.WebDriverAgent.xctrunner"
	actual := "dev.team.WebDriverAgent"
	checks, sessions := 0, 0
	active := ""
	driver := Driver{transport: testTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Hostname() != device.pairedAddress.String() || req.URL.Port() != "8100" {
			t.Fatalf("unpaired endpoint %v", req.URL)
		}
		var value string
		switch req.Method + " " + req.URL.Path {
		case "GET /status":
			checks++
			value = fmt.Sprintf(`{"sessionId":%q,"value":{"ready":true,"os":{"name":"iOS"},"build":{"productBundleIdentifier":%q}}}`, active, actual)
		case "POST /session":
			sessions++
			active = "accepted"
			value = `{"value":{"sessionId":"accepted"}}`
		case "GET /session/accepted":
			value = `{"value":{"sessionId":"accepted"}}`
		default:
			t.Fatalf("unexpected WDA command %s %v", req.Method, req.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(value))}, nil
	})}
	ctx := t.Context()
	if err := driver.Probe(ctx, device); err != nil {
		t.Fatal(err)
	}
	if _, err := driver.OpenSession(ctx, device, fixtureApp); err != nil {
		t.Fatal(err)
	}
	actual = device.WDAOptions.BundleID // WDA builds can report the full runner ID.
	if _, err := driver.AttachSession(ctx, device, fixtureApp, active); err != nil {
		t.Fatal(err)
	}
	actual = "dev.other.WebDriverAgent"
	if err := driver.Probe(ctx, device); !errors.Is(err, ErrWDAIdentity) {
		t.Fatal("prepare accepted wrong WDA", err)
	}
	if _, err := driver.OpenSession(ctx, device, fixtureApp); !errors.Is(err, ErrWDAIdentity) {
		t.Fatal("open accepted wrong WDA", err)
	}
	if _, err := driver.AttachSession(ctx, device, fixtureApp, active); !errors.Is(err, ErrWDAIdentity) {
		t.Fatal("resume accepted wrong WDA", err)
	}
	if checks != 6 || sessions != 1 {
		t.Fatal("unexpected WDA status reads or session creation", checks, sessions)
	}
}
