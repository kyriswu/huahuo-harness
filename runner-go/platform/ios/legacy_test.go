package ios

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

const legacyFixtureUDID = "00008020-001A2C881108002E"

func legacyInfoFixture(t *testing.T, id, version string) []byte {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"UniqueDeviceID": id, "ProductType": "iPhone11,6", "ProductVersion": version,
		"DeviceName": "Legacy iPhone fixture", "DeviceClass": "iPhone",
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestLegacyUDIDsDeduplicatesPhysicalAttachments(t *testing.T) {
	const oldID = "0123456789abcdef0123456789abcdef01234567"
	raw := []byte(`{"deviceList":["` + legacyFixtureUDID + `","` + oldID + `","` + strings.ToLower(legacyFixtureUDID) + `"]}`)
	ids, err := legacyUDIDs(raw)
	if err != nil || len(ids) != 2 {
		t.Fatalf("USB/network duplicates must retain two physical identities: %v, %v", ids, err)
	}
	seen := map[string]bool{}
	for _, id := range ids {
		seen[strings.ToLower(id)] = true
	}
	if !seen[strings.ToLower(legacyFixtureUDID)] || !seen[oldID] {
		t.Fatalf("physical identity changed: %v", ids)
	}
	ids, err = legacyUDIDs([]byte(`{"deviceList":[]}`))
	if err != nil || len(ids) != 0 {
		t.Fatalf("an explicitly empty successful list is valid: %v, %v", ids, err)
	}
}

func TestLegacyUDIDsRejectsInvalidInventory(t *testing.T) {
	for _, raw := range []string{
		``, `{}`, `null`, `[]`, `{"deviceList":null}`, `{"deviceList":"private-fixture"}`,
		`{"deviceList":[null]}`, `{"deviceList":["simulator-id"]}`,
		`{"deviceList":["00000000-0000000000000000"]}`,
		`{"deviceList":["ffffffffffffffffffffffffffffffffffffffff"]}`,
		`{"deviceList":["` + legacyFixtureUDID + `"]} trailing-private-fixture`,
	} {
		t.Run(raw, func(t *testing.T) {
			if ids, err := legacyUDIDs([]byte(raw)); err == nil || len(ids) != 0 {
				t.Fatalf("invalid inventory must not become usable identity: %v, %v", ids, err)
			}
		})
	}
}

func TestLegacyDeviceSupportsIOS15And16WithoutAnUnboundEndpoint(t *testing.T) {
	for _, version := range []string{"15.0", "15.8.4", "16.0", "16.7.14"} {
		t.Run(version, func(t *testing.T) {
			device, err := legacyDevice(legacyFixtureUDID, legacyInfoFixture(t, legacyFixtureUDID, version))
			if err != nil || !isConnectedDevice(device) || device.UDID != legacyFixtureUDID ||
				device.OSVersion != version || device.Model != "iPhone11,6" || device.Name != "Legacy iPhone fixture" {
				t.Fatalf("trusted legacy device was not identified: %+v, %v", device, err)
			}
			if device.WDAEndpoint != "" {
				t.Fatalf("inventory cannot attest ownership of a localhost WDA socket: %q", device.WDAEndpoint)
			}
		})
	}
	for _, version := range []string{"14.8.1", "17.0", "18.5", "27.0"} {
		_, err := legacyDevice(legacyFixtureUDID, legacyInfoFixture(t, legacyFixtureUDID, version))
		if !errors.Is(err, errNotLegacyIOS) {
			t.Fatalf("%s must not claim the legacy runtime: %v", version, err)
		}
	}
}

func TestLegacyDeviceRejectsUnverifiedOrMalformedIdentity(t *testing.T) {
	const otherID = "00008020-001A2C881108003E"
	for _, fields := range []map[string]any{
		{"UniqueDeviceID": otherID}, {"UniqueDeviceID": ""}, {"UniqueDeviceID": 123},
		{"ProductType": "Mac17,9"}, {"ProductType": "iPhone"}, {"ProductType": nil},
		{"ProductVersion": ""}, {"ProductVersion": "15beta"}, {"ProductVersion": "16.0\n"},
	} {
		var info map[string]any
		if err := json.Unmarshal(legacyInfoFixture(t, legacyFixtureUDID, "16.0"), &info); err != nil {
			t.Fatal(err)
		}
		for key, value := range fields {
			info[key] = value
		}
		raw, err := json.Marshal(info)
		if err != nil {
			t.Fatal(err)
		}
		device, err := legacyDevice(legacyFixtureUDID, raw)
		if err == nil || isConnectedDevice(device) {
			t.Fatalf("invalid fields %v became an authorized phone: %+v, %v", fields, device, err)
		}
	}
	for _, raw := range [][]byte{nil, []byte(`null`), []byte(`{}`), []byte(`{"UniqueDeviceID":`), append(legacyInfoFixture(t, legacyFixtureUDID, "16.0"), []byte(` trailing`)...)} {
		if device, err := legacyDevice(legacyFixtureUDID, raw); err == nil || isConnectedDevice(device) {
			t.Fatalf("invalid info became a usable device: %+v, %v", device, err)
		}
	}
	if device, err := legacyDevice("simulator-id", legacyInfoFixture(t, "simulator-id", "16.0")); err == nil || isConnectedDevice(device) {
		t.Fatalf("invalid expected identity was accepted: %+v, %v", device, err)
	}
}

func TestDiscoverLegacySelectsOnlyTrustedLegacyDevicesByUDID(t *testing.T) {
	const modernID = "00008110-1234ABCD5678EF00"
	const oldID = "0123456789abcdef0123456789abcdef01234567"
	var commands []string
	devices, err := discoverLegacy(t.Context(), func(_ context.Context, args ...string) ([]byte, error) {
		command := strings.Join(args, " ")
		commands = append(commands, command)
		switch command {
		case "list":
			return []byte(`{"deviceList":["` + legacyFixtureUDID + `","` + modernID + `","` + oldID + `","` + legacyFixtureUDID + `"]}`), nil
		case "lockdown get --udid=" + legacyFixtureUDID:
			return legacyInfoFixture(t, legacyFixtureUDID, "16.0"), nil
		case "lockdown get --udid=" + modernID:
			return legacyInfoFixture(t, modernID, "18.5"), nil
		case "lockdown get --udid=" + oldID:
			return legacyInfoFixture(t, oldID, "14.8.1"), nil
		default:
			t.Fatalf("unexpected command, every phone operation must use its exact UDID: %q", command)
			return nil, nil
		}
	})
	if err != nil || len(devices) != 1 || devices[0].UDID != legacyFixtureUDID || !isConnectedDevice(devices[0]) {
		t.Fatalf("legacy selection failed: %+v, %v", devices, err)
	}
	if len(commands) != 4 {
		t.Fatalf("duplicate attachment must not trigger duplicate reads: %v", commands)
	}
}

func TestDiscoverLegacyDoesNotAuthorizeAnUntrustedInfoFallback(t *testing.T) {
	devices, err := discoverLegacy(t.Context(), func(_ context.Context, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "list":
			return []byte(`{"deviceList":["` + legacyFixtureUDID + `"]}`), nil
		case "lockdown get --udid=" + legacyFixtureUDID:
			return nil, errors.New("trust dialog is pending")
		case "info --udid=" + legacyFixtureUDID:
			return legacyInfoFixture(t, legacyFixtureUDID, "16.0"), nil
		default:
			t.Fatalf("unexpected command: %v", args)
			return nil, nil
		}
	})
	if err != nil || len(devices) != 1 || devices[0].Connection != Unauthorized || devices[0].WDAEndpoint != "" {
		t.Fatalf("untrusted display metadata must not authorize WDA: %+v, %v", devices, err)
	}
}

func TestDiscoverLegacyRejectsIdentityMismatchAndInvalidReplies(t *testing.T) {
	for _, output := range [][]byte{[]byte(`{}`), []byte(`null`), legacyInfoFixture(t, "00008020-001A2C881108003E", "16.0")} {
		devices, err := discoverLegacy(t.Context(), func(_ context.Context, args ...string) ([]byte, error) {
			if reflect.DeepEqual(args, []string{"list"}) {
				return []byte(`{"deviceList":["` + legacyFixtureUDID + `"]}`), nil
			}
			return output, nil
		})
		if err == nil || len(devices) != 0 {
			t.Fatalf("unverifiable device must fail discovery: %+v, %v", devices, err)
		}
	}
}

func TestModernInventoryDoesNotNeedLegacyHelper(t *testing.T) {
	modern := Device{UDID: legacyFixtureUDID, OSVersion: "18.5", Connection: Connected}
	routes := muxTransports{muxTransport{udid: strings.ToLower(legacyFixtureUDID), kind: "USB", session: "19"}: true}
	if needsLegacyInventory([]Device{modern}, routes) {
		t.Fatal("modern-only Mac unexpectedly depends on legacy helper")
	}
	if !needsLegacyInventory(nil, routes) {
		t.Fatal("unrecognized physical phone must trigger legacy discovery")
	}
	modern.OSVersion = "16.0"
	if !needsLegacyInventory([]Device{modern}, routes) {
		t.Fatal("iOS16 must use legacy discovery")
	}
	if needsLegacyInventory(nil, muxTransports{}) {
		t.Fatal("empty Mac must not launch legacy helper")
	}
}
