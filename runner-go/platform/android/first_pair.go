package android

import (
	"context"
	"net/netip"
	"strings"
	"time"
)

// ConnectPaired confirms the peer named by the successful adb pair handshake.
// ADB normally connects on its own. If its transport hasn't appeared yet,
// try only the TLS connect advertisement for this GUID on the paired host.
func (d *Driver) ConnectPaired(ctx context.Context, pairingAddress, guid string) bool {
	paired, err := netip.ParseAddrPort(pairingAddress)
	if err != nil || !wirelessDNSName.MatchString(guid) || strings.Contains(guid, " ") {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	tried := make(map[string]bool)
	for attempt := 0; attempt < 5 && ctx.Err() == nil; attempt++ {
		routes, err := d.routes(ctx)
		if err != nil {
			return false
		}
		for _, route := range routes {
			endpoint, _ := netip.ParseAddrPort(route.ConnectionID)
			instance, secure := strings.CutSuffix(strings.TrimSuffix(route.ConnectionID, "."), "."+secureADBService)
			if ((secure && instance == guid) || (endpoint.IsValid() && endpoint.Addr() == paired.Addr())) && d.matchesPairedDevice(ctx, route, guid) {
				return true
			}
		}
		output, _ := d.run(ctx, listLimit, time.Second, d.options.ADBPath, "mdns", "services")
		endpoint := pairedAdvertisement(parseMDNSServices(output), guid, paired)
		if endpoint != "" && !tried[endpoint] {
			tried[endpoint] = true
			if d.connectPairedEndpoint(ctx, routes, endpoint, guid) {
				return true
			}
		}
		if attempt < 4 {
			select {
			case <-ctx.Done():
				return false
			case <-time.After(350 * time.Millisecond):
			}
		}
	}
	return false
}

func pairedAdvertisement(ads []wirelessCandidate, guid string, paired netip.AddrPort) string {
	var target string
	for _, ad := range ads {
		address, err := netip.ParseAddrPort(ad.endpoint)
		if err != nil || address.Addr() != paired.Addr() || address == paired || ad.instance != guid {
			continue
		}
		if target != "" && target != ad.endpoint {
			return ""
		}
		target = ad.endpoint
	}
	for _, ad := range ads {
		if ad.endpoint == target && ad.instance != guid {
			return ""
		}
	}
	return target
}

func (d *Driver) matchesPairedDevice(ctx context.Context, route Device, guid string) bool {
	if route.USB || route.Connection != "connected" || route.TransportID == "" {
		return false
	}
	s := Session{driver: d, connectionID: route.ConnectionID, transportID: route.TransportID}
	// Pin every read to this transport. Some builds hide the GUID from shell;
	// the serial embedded in the authenticated pairing GUID also identifies them.
	raw, _ := s.command(ctx, smallLimit, time.Second, "shell", "getprop", "persist.adb.wifi.guid")
	if actual := strings.TrimSpace(string(raw)); actual != "" {
		return actual == guid
	}
	hash := d.probe(ctx, &s)
	return hash != "" && hardwareForDNS(guid, map[string]bool{hash: true}) == hash
}

func (d *Driver) connectPairedEndpoint(ctx context.Context, before []Device, endpoint, guid string) bool {
	for _, route := range before {
		if route.ConnectionID == endpoint {
			return false
		}
	}
	return d.connectVerifiedEndpoint(ctx, endpoint, false, func(route Device) bool {
		return d.matchesPairedDevice(ctx, route, guid)
	})
}
