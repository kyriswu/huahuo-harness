package ios

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestDisplayInventoryTracksMuxAndReconcilesCoreDevice(t *testing.T) {
	const first = "00008030-000E1CE42210402E"
	const second = "00008030-000E1CE42210402F"
	a := Device{UDID: first, Connection: Connected, Name: "First"}
	b := Device{UDID: second, Connection: Connected, Name: "Second"}
	network := muxTransport{udid: strings.ToLower(first), kind: "Network", session: "21"}
	usb := muxTransport{udid: strings.ToLower(second), kind: "USB", session: "22"}
	now := time.Now()
	var cached CoreDeviceInventory
	var fullReads int
	var hintErr, coreErr error
	hints := muxTransports{network: true}
	core := []Device{a}
	step := func(wantReads, wantDevices int) []Device {
		t.Helper()
		result, err := cached.discover(context.Background(), func() time.Time { return now },
			func(context.Context) (muxTransports, error) { return hints, hintErr },
			func(context.Context) ([]Device, error) { fullReads++; return core, coreErr }, readWirelessLink)
		if err != coreErr || fullReads != wantReads || len(result) != wantDevices {
			t.Fatalf("got devices=%v reads=%d err=%v, want %d reads=%d err=%v", result, fullReads, err, wantDevices, wantReads, coreErr)
		}
		return result
	}
	step(1, 1)
	now = now.Add(3 * time.Second)
	step(1, 1)[0].Name = "modified by caller"
	if step(1, 1)[0].Name != "First" {
		t.Fatal("cached slice escaped")
	}
	// The new attachment is reported by usbmux first. Keep asking CoreDevice
	// on every call until it also sees the phone.
	hints = muxTransports{network: true, usb: true}
	step(2, 1)
	core = []Device{a, b}
	step(3, 2)
	step(3, 2)
	otherNetwork := network
	otherNetwork.session = "25"
	hints = muxTransports{otherNetwork: true, usb: true}
	step(4, 2)
	// Remove the attachment, then verify a second device visible only in
	// CoreDevice gets discovered on the short fallback and never cached.
	hints = muxTransports{otherNetwork: true}
	core = []Device{a}
	step(5, 1)
	core = []Device{a, b}
	now = now.Add(coreDisplayInterval)
	step(6, 2)
	step(7, 2)
	core = []Device{a}
	step(8, 1)
	hintErr = errors.New("mux unavailable")
	step(9, 1)
	step(10, 1)
	coreErr, core = errors.New("core unavailable"), nil
	step(11, 0)
	hintErr, coreErr, core = nil, nil, []Device{a}
	step(12, 1)
}

func TestDisplayMuxHintsIncludeAllTransportsAndDetectAddressChange(t *testing.T) {
	const udid = "00008030-000E1CE42210402E"
	a := muxTestRow(udid, "Network", "AQID")
	b := muxTestRow(udid, "USB", "")
	c := muxTestRow(strings.ReplaceAll(udid, "-", ""), "Network", "AQQE")
	list, err := muxTransportList([]byte(muxTestPlist(a, b, c)))
	if err != nil || len(list) != 3 {
		t.Fatalf("got %v, %v", list, err)
	}
	for row := range list {
		if row.udid != strings.ToLower(udid) {
			t.Fatal("identity not canonicalized")
		}
	}
	if _, err := muxTransportList([]byte(muxTestPlist(muxTestRow(udid, "unknown", "")))); err == nil {
		t.Fatal("unknown transport accepted for caching")
	}
}
