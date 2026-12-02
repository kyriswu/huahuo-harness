package android

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const oldRoute = "192.168.4.20:37001"
const newRoute = "192.168.4.20:37002"
const wirelessInstance = "adb-AbC_test-123-a1b2c3"

type reconnectFixture struct {
	route       string
	serial      string
	seen        []string
	connectPort string
	discovered  string
	exists      bool
}

func (f *reconnectFixture) dispatch(_ context.Context, _ int, _ string, args ...string) ([]byte, error) {
	call := strings.Join(args, " ")
	f.seen = append(f.seen, call)
	switch {
	case call == "devices -l":
		output := "List of devices attached\n"
		if f.exists {
			output += f.route + " device model:OPPO_Test transport_id:41\n"
		}
		return []byte(output), nil
	case call == "-t 41 shell getprop ro.serialno":
		return []byte(f.serial + "\n"), nil
	case call == "-t 41 shell getprop ro.build.version.release":
		return []byte("15\n"), nil
	case call == "-t 41 shell settings get global device_name":
		return []byte("Fixture phone\n"), nil
	case call == "mdns services":
		return []byte(f.discovered), nil
	case call == "connect "+f.connectPort:
		f.route, f.exists = f.connectPort, true
		return []byte("connected to " + f.route + "\n"), nil
	case call == "disconnect "+f.connectPort:
		f.exists = false
		return []byte("disconnected " + f.route + "\n"), nil
	case strings.HasPrefix(call, "connect "):
		return []byte("failed to connect\n"), nil
	}
	return nil, errors.New("unexpected command")
}

func newReconnectFixture(t *testing.T, f *reconnectFixture) *Driver {
	d := New(Options{ADBPath: "adb-fixture", ReconnectStatePath: filepath.Join(t.TempDir(), "wireless.json"), Run: f.dispatch})
	d.bonjourRun = nil
	return d
}

func TestWirelessTrustPersistsOnlyVerifiedWirelessHash(t *testing.T) {
	f := &reconnectFixture{route: oldRoute, serial: testSerial, exists: true}
	d := newReconnectFixture(t, f)
	devices, err := d.Discover(context.Background())
	if err != nil || len(devices) != 1 || devices[0].HardwareHash != AndroidHardwareHash(testSerial) {
		t.Fatalf("verified device output: %+v %v", devices, err)
	}
	path := d.options.ReconnectStatePath
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("wrong private state permissions: %v", err)
	}
	bytes, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(bytes), AndroidHardwareHash(testSerial)) ||
		strings.Contains(string(bytes), testSerial) || strings.Contains(string(bytes), oldRoute) {
		t.Fatalf("non-minimal persisted identity: %q %v", bytes, err)
	}
	restored := New(d.options)
	if !restored.trustedWireless()[AndroidHardwareHash(testSerial)] {
		t.Fatal("verified identity disappeared on restart")
	}
	for _, call := range f.seen {
		if strings.HasPrefix(call, "connect ") || call == "mdns services" {
			t.Fatal("already connected phone caused active discovery")
		}
	}
}

func TestWirelessReconnectIgnoresPairingAndStaleAndVerifiesNumericIdentity(t *testing.T) {
	f := &reconnectFixture{serial: testSerial, connectPort: newRoute, discovered: "List of discovered mdns services\n" +
		wirelessInstance + " _adb-tls-pairing._tcp 192.168.4.20:55555\n" +
		"adb-other-X _adb-tls-connect._tcp 192.168.4.21:12345\n" +
		wirelessInstance + " _adb-tls-connect._tcp " + oldRoute + "\n" +
		wirelessInstance + " _adb-tls-connect._tcp " + newRoute + "\n" +
		wirelessInstance + " _adb-tls-connect._tcp " + newRoute + "\n"}
	d := newReconnectFixture(t, f)
	h := AndroidHardwareHash(testSerial)
	d.reconnectWireless(context.Background(), map[string]bool{h: true})
	log := strings.Join(f.seen, "\n")
	if !f.exists || f.route != newRoute || !strings.Contains(log, "-t 41 shell getprop ro.serialno") ||
		strings.Count(log, "connect "+newRoute) != 1 || strings.Contains(log, "55555") || strings.Contains(log, "4.21:12345") {
		t.Fatalf("unexpected discovery or duplicate attempt: %s", log)
	}
}

func TestWirelessMismatchedNewRouteIsNotPublishedOrReused(t *testing.T) {
	f := &reconnectFixture{serial: "unexpected-hardware", connectPort: newRoute, discovered: "List of discovered mdns services\n" +
		wirelessInstance + " _adb-tls-connect._tcp " + newRoute + "\n"}
	d := newReconnectFixture(t, f)
	h := AndroidHardwareHash(testSerial)
	d.reconnectWireless(context.Background(), map[string]bool{h: true})
	log := strings.Join(f.seen, "\n")
	if f.exists || !strings.Contains(log, "disconnect "+newRoute) ||
		d.wirelessRouteMatches(newRoute, AndroidHardwareHash(f.serial)) {
		t.Fatalf("foreign route was retained/trusted: %s", log)
	}
	// An existing connection can belong to another workflow, so leave it alone.
	f.exists, f.route, f.seen = true, newRoute, nil
	d.reconnectWireless(context.Background(), map[string]bool{h: true})
	if strings.Contains(strings.Join(f.seen, "\n"), "connect "+newRoute) {
		t.Fatal("reconnect changed a preexisting transport")
	}
}

func TestCanceledWirelessReconnectStartsNoCommand(t *testing.T) {
	f := &reconnectFixture{}
	d := newReconnectFixture(t, f)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	d.reconnectWireless(ctx, map[string]bool{AndroidHardwareHash(testSerial): true})
	if len(f.seen) != 0 {
		t.Fatalf("issued commands after cancellation: %v", f.seen)
	}
}

func TestLastVerifiedRouteWithoutAdvertisement(t *testing.T) {
	h := AndroidHardwareHash(testSerial)
	for _, tc := range []struct {
		name, serial string
		want         bool
	}{{"same phone", testSerial, true}, {"address reassigned", "DifferentSerial", false}} {
		t.Run(tc.name, func(t *testing.T) {
			f := &reconnectFixture{serial: tc.serial, connectPort: newRoute}
			d := newReconnectFixture(t, f)
			d.RestoreWirelessRoute(h, newRoute)
			if len(d.wireless.recent) != 0 {
				t.Fatal("a receipt alone enrolled an unknown wireless phone")
			}
			d.options.WirelessPairs = []WirelessPair{{h, oldRoute}}
			d.RestoreWirelessRoute(h, newRoute)
			d.SetReconnectPolicy([]string{h}, nil)
			d.reconnectWireless(t.Context(), map[string]bool{h: true})
			for _, call := range f.seen {
				if strings.HasPrefix(call, "connect ") {
					t.Fatal("held phone used cached endpoint")
				}
			}
			f.seen = nil
			d.SetReconnectPolicy([]string{}, nil)
			d.reconnectWireless(t.Context(), map[string]bool{h: true})
			if f.exists != tc.want || !strings.Contains(strings.Join(f.seen, "\n"), "-t 41 shell getprop ro.serialno") {
				t.Fatalf("route after identity check: %v, calls: %v", f.exists, f.seen)
			}
		})
	}
}

func TestReconnectRotatesPhonesAndPrefersAdvertisedPortOverPin(t *testing.T) {
	f := &reconnectFixture{}
	d := newReconnectFixture(t, f)
	missing := map[string]bool{}
	endpoints := []string{"192.168.4.11:40001", "192.168.4.12:40002", "192.168.4.13:40003"}
	for i, serial := range []string{"phoneA", "phoneB", "phoneC"} {
		h := AndroidHardwareHash(serial)
		missing[h] = true
		f.discovered += "adb-" + serial + "-nonce _adb-tls-connect._tcp " + endpoints[i] + "\n"
		if i == 0 {
			d.options.WirelessPairs = []WirelessPair{{h, oldRoute}}
		}
	}
	seen := map[string]bool{}
	for turn := 0; turn < 3; turn++ {
		f.seen = nil
		d.reconnectWireless(t.Context(), missing)
		attempts := 0
		for _, call := range f.seen {
			if endpoint, dial := strings.CutPrefix(call, "connect "); dial {
				attempts++
				if endpoint == oldRoute && !seen[endpoints[0]] {
					t.Fatal("old pin was tried before current ad")
				}
				seen[endpoint] = true
			}
		}
		if attempts > reconnectLimit {
			t.Fatalf("unbounded scan: %v", f.seen)
		}
	}
	for _, endpoint := range endpoints {
		if !seen[endpoint] {
			t.Fatalf("starved phone %s, attempted %v", endpoint, seen)
		}
	}
}

func TestReconnectHonorsCloudHoldAtPointOfConnection(t *testing.T) {
	f := &reconnectFixture{serial: testSerial, connectPort: newRoute, discovered: wirelessInstance + " _adb-tls-connect._tcp " + newRoute}
	d := newReconnectFixture(t, f)
	hash := AndroidHardwareHash(testSerial)
	d.SetReconnectPolicy([]string{hash}, nil)
	d.reconnectWireless(t.Context(), map[string]bool{hash: true})
	if f.exists {
		t.Fatal("held phone was connected")
	}
	d.SetReconnectPolicy([]string{}, []string{hash})
	d.reconnectWireless(t.Context(), map[string]bool{hash: true})
	if !f.exists {
		t.Fatal("selected phone did not reconnect")
	}
}

func TestBonjourFallbackUsesLatestScopedSRVAndNeverResolvesForeignServices(t *testing.T) {
	f := &reconnectFixture{serial: testSerial, connectPort: newRoute, discovered: "List of discovered mdns services\n"}
	d := newReconnectFixture(t, f)
	var lookups []string
	d.bonjourRun = func(_ context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if limit > listLimit || binary != bonjourBinary {
			t.Fatalf("unbounded Bonjour command %s", binary)
		}
		call := strings.Join(args, " ")
		lookups = append(lookups, call)
		switch call {
		case "-B _adb-tls-connect._tcp local":
			return []byte("18:20:43.100  Add  2 5 local. _adb-tls-connect._tcp. " + wirelessInstance + "\n" +
				"18:20:43.110  Add  2 5 local. _adb-tls-connect._tcp. adb-foreign-GHXR09\n"), nil
		case "-L " + wirelessInstance + " _adb-tls-connect._tcp local":
			return []byte("18:20:43.200 " + wirelessInstance + "._adb-tls-connect._tcp.local. can be reached at phone.local.:37001 (interface 5)\n" +
				"18:20:43.210 " + wirelessInstance + "._adb-tls-connect._tcp.local. can be reached at phone.local.:37002 (interface 5)\n"), nil
		case "-G v4v6 phone.local.":
			return []byte("18:20:43.300 Add 2 5 phone.local. 192.168.4.20 120\n" +
				"18:20:43.310 Add 2 6 phone.local. 192.168.4.55 120\n"), nil
		default:
			t.Fatalf("unexpected or untrusted Bonjour query: %s", call)
			return nil, nil
		}
	}
	d.reconnectWireless(context.Background(), map[string]bool{AndroidHardwareHash(testSerial): true})
	if !f.exists || f.route != newRoute || len(lookups) != 3 || strings.Contains(strings.Join(f.seen, "\n"), "4.55") {
		t.Fatalf("latest interface-scoped candidate not verified: commands %v lookups %v", f.seen, lookups)
	}
}

func TestDiscoveryWithoutStatePathDoesNotRunReconnect(t *testing.T) {
	f := &reconnectFixture{serial: testSerial, connectPort: newRoute}
	d := New(Options{ADBPath: "adb-fixture", Run: f.dispatch,
		WirelessPairs: []WirelessPair{{HardwareHash: AndroidHardwareHash(testSerial), Endpoint: newRoute}}})
	if _, err := d.Discover(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Join(f.seen, "\n") != "devices -l" || f.exists {
		t.Fatalf("read-only inventory initiated connection work: %v", f.seen)
	}
}

func TestDuplicateHardwarePrefersUSBAndKeepsTheLiveRoute(t *testing.T) {
	d := New(Options{})
	hash := AndroidHardwareHash(testSerial)
	wifi := Device{ID: hash, ConnectionID: newRoute, Connection: "connected", HardwareHash: hash}
	usb := Device{ID: hash, ConnectionID: testSerial, Connection: "connected", HardwareHash: hash, USB: true}
	check := func(want string, devices ...Device) {
		t.Helper()
		got := d.uniqueDevices(devices)
		if len(got) != 1 || got[0].ID != hash || got[0].ConnectionID != want {
			t.Fatalf("want one route %q for %q, got %+v", want, hash, got)
		}
	}
	check(testSerial, wifi, usb)
	check(testSerial, usb, wifi)
	check(newRoute, wifi)
	check(newRoute, usb, wifi)
	d.uniqueDevices(nil)
	usb.Connection = "unauthorized"
	check(newRoute, usb, wifi)
}

func TestReconnectDiscoveryReturnsWhileBackgroundMDNSWaits(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	observing, receivedCancel := make(chan struct{}), make(chan struct{})
	d := New(Options{
		ReconnectStatePath:      filepath.Join(t.TempDir(), "wireless.json"),
		TrustedWirelessHardware: []string{AndroidHardwareHash(testSerial)},
		Run: func(request context.Context, _ int, _ string, args ...string) ([]byte, error) {
			switch strings.Join(args, " ") {
			case "devices -l":
				return []byte("List of devices attached\n"), nil
			case "mdns services":
				close(observing)
				<-request.Done()
				close(receivedCancel)
			default:
				t.Error("discovery unexpectedly attempted a connection")
			}
			return nil, request.Err()
		},
	})
	d.bonjourRun = nil
	result := make(chan error, 1)
	go func() {
		_, err := d.Discover(ctx)
		result <- err
	}()
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("mDNS prevented the foreground discovery return")
	}
	select {
	case <-observing:
		cancel()
	case <-time.After(time.Second):
		t.Fatal("background reconnect scan did not start")
	}
	select {
	case <-receivedCancel:
	case <-time.After(time.Second):
		t.Fatal("background reconnect exceeded parent cancellation")
	}
}
