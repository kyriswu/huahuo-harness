package android

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestNewPairSelectsOnlyItsVerifiedWirelessPeer(t *testing.T) {
	const paired = "192.168.32.10:44001"
	const endpoint = "192.168.32.10:45100"
	const guid = "adb-OPPO123-AbCd09"
	const foreign = "adb-OTHER123-JkLm89"
	tests := []struct {
		name, ads, already, actualGUID, serial string
		connected                              bool
		connects, disconnects                  int
	}{
		{name: "same subnet, distinct phones", ads: foreign + " _adb-tls-connect._tcp. 192.168.32.11:45101\n" + guid + " _adb-tls-connect._tcp. " + endpoint, actualGUID: guid, connected: true, connects: 1},
		{name: "ADB already auto-connected", already: guid + "._adb-tls-connect._tcp.", actualGUID: guid, connected: true},
		{name: "connected numeric peer, hidden GUID", already: endpoint, serial: "OPPO123", connected: true},
		{name: "stale advertisement now points to another phone", ads: guid + " _adb-tls-connect._tcp. " + endpoint, actualGUID: foreign, serial: "OPPO123", connects: 1, disconnects: 1},
		{name: "no connect service", ads: guid + " _adb-tls-pairing._tcp. " + paired},
		{name: "foreign TLS peer with same IP", ads: foreign + " _adb-tls-connect._tcp. " + endpoint, already: endpoint, actualGUID: foreign},
		{name: "conflicting names share endpoint", ads: guid + " _adb-tls-connect._tcp. " + endpoint + "\n" + foreign + " _adb-tls-connect._tcp. " + endpoint},
		{name: "ambiguous ports", ads: guid + " _adb-tls-connect._tcp. " + endpoint + "\n" + guid + " _adb-tls-connect._tcp. 192.168.32.10:45555"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
			defer cancel()
			bound := tc.already
			connects, disconnects := 0, 0
			d := New(Options{ADBPath: "fake", Run: func(_ context.Context, _ int, _ string, args ...string) ([]byte, error) {
				call := strings.Join(args, " ")
				switch call {
				case "devices -l":
					lines := "List of devices attached\n" + foreign + "._adb-tls-connect._tcp. device transport_id:2\n"
					if bound != "" {
						lines += bound + " device transport_id:3\n"
					}
					return []byte(lines), nil
				case "mdns services":
					return []byte(tc.ads), nil
				case "connect " + endpoint:
					connects++
					bound = endpoint
					return []byte("connected to " + endpoint + "\n"), nil
				case "disconnect " + endpoint:
					disconnects++
					bound = ""
					return nil, nil
				case "-t 3 shell getprop persist.adb.wifi.guid":
					return []byte(tc.actualGUID), nil
				case "-t 3 shell getprop ro.serialno":
					return []byte(tc.serial), nil
				default:
					t.Fatalf("used unexpected transport/command %q", call)
					return nil, nil
				}
			}})
			if got := d.ConnectPaired(ctx, paired, guid); got != tc.connected || connects != tc.connects || disconnects != tc.disconnects {
				t.Fatalf("connected=%t, connect commands=%d, disconnect commands=%d", got, connects, disconnects)
			}
		})
	}
}
