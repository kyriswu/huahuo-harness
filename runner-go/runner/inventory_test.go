package runner

import (
	"context"
	"errors"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type inventoryDriver struct {
	Driver
	phones []protocol.Device
	err    error
}

func (d *inventoryDriver) Discover(context.Context) ([]protocol.Device, error) {
	return d.phones, d.err
}

func TestPartialInventoryDoesNotReportSiblingsOfflineOrReuseAnOldRoute(t *testing.T) {
	_, d := versionFixture()
	android := &inventoryDriver{phones: []protocol.Device{d}}
	i := d
	i.ID, i.ConnectionID = "iphone", "usb-iphone"
	ios := &inventoryDriver{phones: []protocol.Device{i}}
	s := Service{Drivers: map[string]Driver{protocol.Android: android, protocol.IOS: ios}}
	previous := map[string]recentDevice{}
	now := time.Now()
	read := func() (devices, reports, menu []protocol.Device) {
		t.Helper()
		devices, failed, err := s.inventory(t.Context())
		if android.err != nil && (err == nil || len(failed) != 1 || failed[0] != protocol.Android) {
			t.Fatalf("failure was lost: %v %v", err, failed)
		}
		found := make(map[string]protocol.Device, len(devices))
		for _, d := range devices {
			found[d.ID] = d
		}
		reports, menu = reconcileInventory(devices, found, previous, failed, now)
		return devices, reports, menu
	}
	read()
	android.err = errors.New("ADB list timed out")
	ios.phones = nil
	now = now.Add(time.Second)
	if keep := keepScreenSubscriptions(previous, []string{protocol.Android}, now); len(keep) != 1 || keep[0] != d.ID {
		t.Fatal("intermittent scan lost the subscription", keep)
	}
	devices, reports, menu := read()
	if len(devices) != 0 || len(reports) != 1 || reports[0].ID != i.ID || reports[0].Connection != "offline" || len(menu) != 1 || menu[0].ID != d.ID {
		t.Fatalf("partial inventory: routable=%v cloud=%v menu=%v", devices, reports, menu)
	}
	now = now.Add(45 * time.Second)
	if keep := keepScreenSubscriptions(previous, []string{protocol.Android}, now); len(keep) != 0 {
		t.Fatal("stale subscription still runs", keep)
	}
	_, reports, menu = read()
	if len(reports) != 0 || len(menu) != 0 {
		t.Fatal("stale phone remained current", reports, menu)
	}
	android.err = nil
	read()
	android.phones = nil
	_, reports, _ = read()
	if len(reports) != 1 || reports[0].ID != d.ID || reports[0].Connection != "offline" {
		t.Fatal("real disconnect lost", reports)
	}
}

func TestPartialInventoryDoesNotRecordAFakeDisconnection(t *testing.T) {
	s := Service{Store: recoveryStore(t)}
	j := journal(step("read", "assertVisible"))
	id := j.Assignment.Job.RunID
	active := map[string]Journal{id: j}
	var inventory map[string]protocol.Device
	tick := func(failed ...string) {
		t.Helper()
		if err := s.schedule(t.Context(), active, map[string]bool{}, inventory, nil, failed...); err != nil {
			t.Fatal(err)
		}
	}
	tick(protocol.Android)
	if active[id].PausedFor != "" || len(active[id].Events) != 0 {
		t.Fatal("scan error became a disconnect", active[id])
	}
	inventory = map[string]protocol.Device{j.Assignment.DeviceID: {
		ID: j.Assignment.HardwareHash, Connection: "connected", IdentityUnconfirmed: true, Platform: protocol.Android,
	}}
	tick()
	if active[id].PausedFor != "" || len(active[id].Events) != 0 {
		t.Fatal("serial read failure became a disconnect", active[id])
	}
	inventory = nil
	tick()
	if active[id].PausedFor != "disconnected" {
		t.Fatal("confirmed unplug was not recorded")
	}
}
