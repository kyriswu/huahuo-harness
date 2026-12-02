package android

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testSerial = "AbC_test-123"
const appID = "com.hangzhouchuda.huahuoai"
const service = "adb-AbC_test-123-abc._adb-tls-connect._tcp"
const listing = "List of devices attached\n" +
	service + " device product:oppo model:OPPO_A00 transport_id:41\n" +
	"usb unauthorized usb:20-4 transport_id:21\n" +
	"emulator-5554 device model:fake transport_id:19\n"

const activities = "    topResumedActivity=ActivityRecord{7ce90 u0 " + appID + "/.MainActivity t26}\n"
const tree = `<?xml version="1.0" encoding="UTF-8" standalone="yes" ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="` + appID + `" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2220]"><node text="已确认" resource-id="` + appID + `:id/status" class="android.widget.TextView" package="` + appID + `" content-desc="结果" clickable="true" enabled="true" bounds="[20,30][120,130]"/></node></hierarchy>` + "\nUI hierchary dumped to: /dev/stdout\n"

type fixture struct {
	calls      []string
	serial     string
	foreground string
	onDump     func()
}

func (f *fixture) run(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if limit <= 0 || exe != "adb-fixture" {
		return nil, errors.New("invalid command bounds")
	}
	arg := strings.Join(args, " ")
	f.calls = append(f.calls, arg)
	switch arg {
	case "devices -l":
		return []byte(listing), nil
	case "-t 41 shell getprop ro.serialno":
		return []byte(f.serial + "\n"), nil
	case "-t 41 shell getprop ro.build.version.release":
		return []byte("15\r\n"), nil
	case "-t 41 shell settings get global device_name":
		return []byte("桌面测试机\n"), nil
	case "-t 41 shell dumpsys activity activities":
		return []byte(f.foreground), nil
	case "-t 41 shell pm list packages " + serverPackage:
		return []byte("package:" + serverPackage), nil
	case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
		if f.onDump != nil {
			f.onDump()
		}
		return []byte(tree), nil
	case "-t 41 shell input tap 70 80":
		return nil, nil
	}
	return nil, errors.New("unexpected command: " + arg)
}

func (f *fixture) driver() *Driver {
	return New(Options{ADBPath: "adb-fixture", NodeID: "r1", Run: f.run})
}

func TestDiscoverUsesStableSerialAndNumericTransport(t *testing.T) {
	f := fixture{serial: testSerial}
	devices, err := f.driver().Discover(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 2 {
		t.Fatalf("got %d devices", len(devices))
	}
	device := devices[0]
	if device.ID != AndroidHardwareHash(testSerial) || device.HardwareHash != device.ID || device.ConnectionID != service ||
		device.TransportID != "41" || device.Model != "OPPO A00" || device.Name != "桌面测试机" ||
		device.OSVersion != "15" || device.Connection != "connected" || device.USB {
		t.Fatalf("unexpected device %+v", device)
	}
	if devices[1].HardwareHash != "" || devices[1].Connection != "unauthorized" {
		t.Fatal("unverified device received a hardware identity")
	}
}

func TestDiscoverReusesMetadataOnlyOnSameVerifiedTransport(t *testing.T) {
	ctx := context.Background()
	f := fixture{serial: testSerial}
	d := f.driver()
	all := []string{"devices -l", "-t 41 shell getprop ro.serialno", "-t 41 shell getprop ro.build.version.release",
		"-t 41 shell settings get global device_name", "-t 41 shell getprop ro.serialno"}
	inventory := listing
	d.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
		if result, err := f.run(ctx, limit, exe, args...); args[0] != "devices" || err != nil {
			return result, err
		}
		return []byte(inventory), nil
	}
	scan := func(want []string) {
		t.Helper()
		f.calls = nil
		devices, err := d.Discover(ctx)
		if err != nil || !slices.Equal(f.calls, want) {
			t.Fatalf("discovery called %v, want %v, error %v", f.calls, want, err)
		}
		if inventory == listing && (len(devices) < 1 || devices[0].HardwareHash != AndroidHardwareHash(f.serial) ||
			devices[0].Name != "桌面测试机" || devices[0].OSVersion != "15") {
			t.Fatalf("wrong discovery report: %+v", devices)
		}
	}
	scan(all)
	scan(all[:2])
	f.serial = "another-phone"
	if _, err := d.Bind(ctx, service, AndroidHardwareHash(testSerial)); !errors.Is(err, ErrIdentity) {
		t.Fatalf("reused route accepted previous hardware identity: %v", err)
	}
	scan(all)
	inventory = "List of devices attached\n"
	scan(all[:1])
	inventory = listing
	scan(all)
	for key, metadata := range d.metadata {
		metadata.expires = time.Now().Add(-time.Second)
		d.metadata[key] = metadata
	}
	scan(all)
	scan(all[:2])
}

func TestDiscoverRetriesFailedMetadata(t *testing.T) {
	f := fixture{serial: testSerial}
	d := f.driver()
	failName := true
	d.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
		if failName && args[len(args)-1] == "device_name" {
			failName = false
			return nil, errors.New("transient metadata failure")
		}
		return f.run(ctx, limit, exe, args...)
	}
	for _, want := range []string{"", "桌面测试机"} {
		devices, err := d.Discover(context.Background())
		if err != nil || len(devices) == 0 || devices[0].Name != want || devices[0].OSVersion != "15" {
			t.Fatalf("unexpected discovery after metadata failure: %+v, %v", devices, err)
		}
	}
}

func TestMatchingVisibleControlBeforeTap(t *testing.T) {
	ctx := context.Background()
	f := fixture{serial: testSerial, foreground: activities}
	s, err := f.driver().Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	nodes, err := s.Hierarchy(ctx, appID)
	if err != nil || len(nodes) != 2 || nodes[1].Description != "结果" || nodes[1].Text != "已确认" {
		t.Fatalf("bad hierarchy count=%d error=%v", len(nodes), err)
	}
	locator := Locator{Using: "id", Value: appID + ":id/status"}
	if err := s.TapTarget(ctx, appID, locator); err != nil {
		t.Fatal(err)
	}
	if got := f.calls[len(f.calls)-1]; got != "-t 41 shell input tap 70 80" {
		t.Fatalf("unexpected tap %s", got)
	}
	for _, call := range f.calls {
		if strings.HasPrefix(call, "-s") {
			t.Fatalf("used mutable serial selector: %s", call)
		}
	}
}

func TestForeignForegroundAndReusedTransportNeverTap(t *testing.T) {
	ctx := context.Background()
	f := fixture{serial: testSerial, foreground: activities}
	s, err := f.driver().Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	locator := Locator{Using: "accessibility id", Value: "结果"}
	f.onDump = func() { f.foreground = strings.ReplaceAll(activities, appID, "com.example.other") }
	if err := s.TapTarget(ctx, appID, locator); !errors.Is(err, ErrForeground) {
		t.Fatalf("unexpected result %v", err)
	}
	f.foreground = activities
	f.onDump = func() { f.serial = "another-phone" }
	if err := s.TapTarget(ctx, appID, locator); !errors.Is(err, ErrIdentity) {
		t.Fatalf("unexpected result %v", err)
	}
	for _, call := range f.calls {
		if strings.Contains(call, "input tap") {
			t.Fatal("tapped an unverified device")
		}
	}
}

func TestCanceledReadDoesNotStartAnyADBCommand(t *testing.T) {
	f := fixture{serial: testSerial}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := f.driver().Discover(ctx); !errors.Is(err, context.Canceled) || len(f.calls) != 0 {
		t.Fatalf("got error %v after %d commands", err, len(f.calls))
	}
}

func TestCanceledHierarchyCannotBecomeATap(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f := fixture{serial: testSerial, foreground: activities, onDump: cancel}
	session, err := f.driver().Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	err = session.TapTarget(ctx, appID, Locator{Using: "accessibility id", Value: "结果"})
	if !errors.Is(err, context.Canceled) || strings.Contains(strings.Join(f.calls, "\n"), "input tap") {
		t.Fatalf("canceled lookup result: %v", err)
	}
}

func TestCommandOutputUsesHardBound(t *testing.T) {
	result, err := ExecCommand(context.Background(), 8, "/bin/sh", "-c", "printf '0123456789abcdef'")
	if !errors.Is(err, ErrOutputLimit) || result != nil {
		t.Fatalf("unbounded command result: %q, %v", result, err)
	}
}

func TestSerialReadFailurePreservesOnlyExactRecentTransport(t *testing.T) {
	serial, listing := testSerial, "List of devices attached\nusb device transport_id:41\n"
	fail := false
	d := New(Options{Run: func(ctx context.Context, _ int, _ string, args ...string) ([]byte, error) {
		switch args[len(args)-1] {
		case "-l":
			return []byte(listing), nil
		case "ro.serialno":
			if fail {
				return nil, context.DeadlineExceeded
			}
			return []byte(serial), nil
		default:
			return []byte("metadata"), nil
		}
	}})
	hash := AndroidHardwareHash(serial)
	scan := func() Device {
		t.Helper()
		phones, err := d.Discover(t.Context())
		if err != nil || len(phones) != 1 {
			t.Fatalf("discovery = %v, %v", phones, err)
		}
		return phones[0]
	}
	checkHint := func(want bool) {
		t.Helper()
		got := scan()
		if got.IdentityUnconfirmed != want || got.HardwareHash != "" || (want && got.ID != hash) {
			t.Fatalf("unexpected identity hint: %+v", got)
		}
	}
	if scan().HardwareHash != hash {
		t.Fatal("phone never verified")
	}
	fail = true
	checkHint(true)
	checkHint(true)
	if _, err := d.Bind(t.Context(), "usb", hash); !errors.Is(err, ErrIdentity) {
		t.Fatal("hint authorized new session", err)
	}
	for key, cached := range d.metadata {
		cached.verifiedAt = time.Now().Add(-identityGrace)
		d.metadata[key] = cached
	}
	checkHint(false)
	fail = false
	scan()
	listing = strings.Replace(listing, "41", "42", 1)
	fail = true
	checkHint(false)
	fail = false
	scan()
	serial = "replacement"
	if newDevice := scan(); newDevice.HardwareHash != AndroidHardwareHash(serial) || newDevice.IdentityUnconfirmed {
		t.Fatal("replacement not fenced", newDevice)
	}
	listing = "List of devices attached\n"
	if devices, err := d.Discover(t.Context()); err != nil || len(devices) != 0 || len(d.metadata) != 0 {
		t.Fatal("unplug retained evidence", devices, err)
	}
}

func TestInventoryBudgetLetsLaterRoutesRunAfterBlockedReaders(t *testing.T) {
	var listing strings.Builder
	listing.WriteString("List of devices attached\n")
	for i := 1; i <= 8; i++ {
		fmt.Fprintf(&listing, "usb%d device transport_id:%d\n", i, i)
	}
	var active, peak atomic.Int32
	d := New(Options{Run: func(ctx context.Context, _ int, _ string, args ...string) ([]byte, error) {
		if args[0] == "devices" {
			return []byte(listing.String()), nil
		}
		n := active.Add(1)
		defer active.Add(-1)
		for old := peak.Load(); n > old && !peak.CompareAndSwap(old, n); old = peak.Load() {
		}
		if args[1] <= "4" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []byte("fixture-phone-" + args[1]), nil
	}})
	for attempt := 0; attempt < 2; attempt++ {
		devices, err := d.discover(t.Context(), 100*time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, device := range devices {
			if device.HardwareHash != "" {
				count++
			}
		}
		if attempt == 1 && count != 4 {
			t.Fatalf("later phones starved: %v", devices)
		}
	}
	if peak.Load() != inventoryWorkers || active.Load() != 0 {
		t.Fatal("unexpected active readers", peak.Load(), active.Load())
	}
}
