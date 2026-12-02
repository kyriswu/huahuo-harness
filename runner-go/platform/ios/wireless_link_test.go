package ios

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestWirelessInventoryDoesNotKeepADeadPairedRouteReady(t *testing.T) {
	d := fixtureDevice()
	d.DebugTransport, d.WDAEndpoint = "wireless", "http://[fd01::1]:8100"
	addr := netip.MustParseAddr("192.168.1.5")
	route := muxTransport{udid: strings.ToLower(d.UDID), kind: "Network", pairedAddress: addr}
	hints := muxTransports{route: true}
	now := time.Now()
	var c CoreDeviceInventory
	var hintErr error
	var direct, alternate bool
	var reads, alternates, fullReads int
	check := func(delta time.Duration, want string, wantReads, wantAlternates int) {
		t.Helper()
		now = now.Add(delta)
		devices, err := c.discover(t.Context(), func() time.Time { return now },
			func(context.Context) (muxTransports, error) { return hints, hintErr },
			func(context.Context) ([]Device, error) { fullReads++; return []Device{d}, nil },
			func(_ context.Context, a netip.Addr, fallback string) bool {
				reads++
				if a.IsValid() && a != addr {
					t.Errorf("unexpected route %s", a)
				}
				if direct && a.IsValid() {
					return true
				}
				if fallback == "" {
					return false
				}
				alternates++
				if fallback != d.UDID {
					t.Errorf("checked a different phone: %s", fallback)
				}
				return alternate
			})
		if err != nil || len(devices) != 1 || devices[0].Connection != want || reads != wantReads || alternates != wantAlternates ||
			(devices[0].Connection == Offline && devices[0].WDAEndpoint != "") || devices[0].HardwareHash != d.HardwareHash {
			t.Fatalf("devices=%+v err=%v reads=%d alternates=%d, want %s, %d, %d", devices, err, reads, alternates, want, wantReads, wantAlternates)
		}
	}
	direct = true
	check(0, Connected, 1, 0)
	direct = false
	check(3*time.Second, Connected, 2, 0)
	check(time.Second, Connected, 2, 0)
	if fullReads != 1 {
		t.Fatalf("expected cached CoreDevice listing, got %d reads", fullReads)
	}
	check(2*time.Second, Offline, 3, 1)
	hintErr = errors.New("inventory temporarily unreadable")
	check(7*time.Second, Offline, 3, 1)
	hintErr = nil
	direct = true
	check(time.Second, Connected, 4, 1)

	// If only the LAN service disappears, a live reply via another Apple
	// route keeps this iPhone online. CoreDevice-only devices need no LAN check.
	hints = muxTransports{}
	check(3*time.Second, Connected, 5, 1)
	alternate = true
	check(3*time.Second, Connected, 6, 2)
	check(5*time.Second, Connected, 6, 2)
}

func TestWirelessInventoryChecksOnlyEligiblePhones(t *testing.T) {
	var c CoreDeviceInventory
	d := fixtureDevice()
	d.DebugTransport = "wireless"
	addr := netip.MustParseAddr("192.168.1.6")
	id := strings.ToLower(d.UDID)
	network := muxTransport{udid: id, kind: "Network", pairedAddress: addr}
	usb := muxTransport{udid: id, kind: "USB"}
	now := time.Now()
	verify := func(routes muxTransports, wantReads int) {
		t.Helper()
		reads := 0
		devices := slices.Clone([]Device{d})
		c.checkWirelessLinks(t.Context(), now, devices, routes, true, func(context.Context, netip.Addr, string) bool { reads++; return false })
		if reads != wantReads || devices[0].Connection != Connected {
			t.Fatalf("reads=%d connection=%s", reads, devices[0].Connection)
		}
		now = now.Add(4 * time.Second)
	}
	verify(muxTransports{network: true, usb: true}, 0)
	c.hold = []string{d.HardwareHash}
	verify(muxTransports{network: true}, 0)
	c.hold = nil
	verify(nil, 0)
	verify(muxTransports{network: true}, 1)
	verify(muxTransports{network: true}, 0)
}
