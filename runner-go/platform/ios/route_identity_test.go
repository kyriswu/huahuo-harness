package ios

import (
	"context"
	"encoding/json"
	"os"
	"testing"
)

func TestCoreDeviceTunnelOwnershipAfterSwitch(t *testing.T) {
	const firstID = "00008030-0000000000000011"
	const secondID = "00008030-0000000000000022"
	row := func(id, addr string) map[string]any {
		return map[string]any{
			"hardwareProperties":   map[string]string{"udid": id, "platform": "iOS", "reality": "physical", "marketingName": "iPhone 11"},
			"deviceProperties":     map[string]string{"name": "iPhone"},
			"connectionProperties": map[string]string{"transportType": "localNetwork", "tunnelState": "connected", "pairingState": "paired", "tunnelIPAddress": addr},
		}
	}
	inventory := func(rows ...map[string]any) []byte {
		data, err := json.Marshal(map[string]any{"info": map[string]string{"outcome": "success"}, "result": map[string]any{"devices": rows}})
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	parse := func(rows ...map[string]any) []Device {
		devices, err := ParseCoreDeviceDevices(inventory(rows...))
		if err != nil {
			t.Fatal(err)
		}
		return devices
	}
	t.Run("same model and name with independent endpoints", func(t *testing.T) {
		devices := parse(row(secondID, "fd11::b"), row(firstID, "fd11::a"))
		if len(devices) != 2 || devices[0].UDID != secondID || devices[0].WDAEndpoint != "http://[fd11::b]:8100" ||
			devices[1].UDID != firstID || devices[1].WDAEndpoint != "http://[fd11::a]:8100" {
			t.Fatal("routes mixed")
		}
	})
	t.Run("two UDIDs receive one socket", func(t *testing.T) {
		devices := parse(row(firstID, "fd11::1"), row(secondID, "fd11::1"))
		if len(devices) != 2 || devices[0].WDAEndpoint != "" || devices[1].WDAEndpoint != "" {
			t.Fatal("both phones should retain inventory identity but lose the ambiguous automatic endpoint")
		}
	})
	t.Run("current and legacy hardware disagree", func(t *testing.T) {
		r := row(secondID, "fd11::b")
		r["properties"] = map[string]any{"hardware": map[string]string{"udid": firstID, "platform": "iOS", "reality": "physical"}}
		if devices := parse(r); len(devices) != 0 {
			t.Fatal("conflicting hardware identity accepted")
		}
	})
	t.Run("just-warmed tunnel collides with attached phone", func(t *testing.T) {
		cold := row(firstID, "")
		cold["connectionProperties"].(map[string]string)["tunnelState"] = "disconnected"
		list := inventory(cold, row(secondID, "fd11::b"))
		command := func(_ context.Context, _ string, args ...string) error {
			switch {
			case args[1] == "list":
				return os.WriteFile(args[len(args)-1], list, 0600)
			case args[1] == "device" && args[5] == firstID:
				return os.WriteFile(args[len(args)-1], []byte(windowDetail(firstID, "localNetwork", "fd11::b")), 0600)
			default:
				t.Fatalf("unexpected lookup %v", args)
				return nil
			}
		}
		devices, err := discoverWithPolicy(t.Context(), command, nil, []string{HardwareHash(firstID)}, 0, false)
		if err != nil || len(devices) != 2 || devices[0].WDAEndpoint != "" || devices[1].WDAEndpoint != "" {
			t.Fatal("freshly opened tunnel shadowed the attached device", err)
		}
	})
}
