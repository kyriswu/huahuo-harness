package main

import (
	"testing"
	"time"

	"huahuo.dev/harness/runner/platform/ios"
)

func TestOnlyGuidedWindowChecksExtendManagedWDABudget(t *testing.T) {
	const udid = "00008030-001E107E3A80002E"
	device := ios.Device{UDID: udid, HardwareHash: ios.HardwareHash(udid)}
	for _, configured := range []time.Duration{0, 45 * time.Second, 120 * time.Second} {
		driver := iosDriver{managed: map[string]managedWDAConfig{udid: {BundleID: "dev.team.WDA.xctrunner", StartupTimeoutMS: configured.Milliseconds()}}}
		for _, mode := range []string{"current", "wired", "wifi"} {
			probe := driver.ForWindowProbe(mode).(iosDriver)
			options, err := probe.wdaOptions(device)
			if err != nil || options.Timeout != max(configured, 115*time.Second) {
				t.Fatalf("%s configured %v: got %v, %v", mode, configured, options.Timeout, err)
			}
		}
		options, err := driver.wdaOptions(device)
		if err != nil || options.Timeout != configured {
			t.Fatalf("ordinary case configured %v: got %v, %v", configured, options.Timeout, err)
		}
	}
}

func TestPairedWiFiRetainsWDAConfigurationWithoutOwningAProcess(t *testing.T) {
	const udid = "00008030-001E107E3A80002E"
	selected := ios.Device{UDID: udid, HardwareHash: ios.HardwareHash(udid)}
	entry := managedWDAConfig{BundleID: "dev.team.WDA.xctrunner", StartupTimeoutMS: 10000}
	driver := iosDriver{wifi: &ios.PairedWiFiInventory{}, managed: map[string]managedWDAConfig{udid: entry}}
	var err error
	selected.WDAOptions, err = driver.wdaOptions(selected)
	if err != nil || selected.WDAOptions.BundleID != entry.BundleID {
		t.Fatal("configured WDA identity was not retained", err)
	}
	process, err := driver.startWDA(t.Context(), selected)
	if err != nil || process != nil || driver.managed[udid] != entry {
		t.Fatal("an external WDA was started, owned or its configuration changed", err)
	}
	driver.managed[selected.HardwareHash] = entry
	if _, err := driver.wdaOptions(selected); err == nil {
		t.Fatal("ambiguous per-device configurations should remain an error")
	}
}
