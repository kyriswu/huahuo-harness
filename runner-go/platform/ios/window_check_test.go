package ios

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func windowDetail(udid, kind, addr string) string {
	return fmt.Sprintf(`{"info":{"outcome":"success"},"result":{"hardwareProperties":{"udid":%q,"reality":"physical"},"connectionProperties":{"transportType":%q,"pairingState":"paired","tunnelState":"connected","tunnelIPAddress":%q}}}`, udid, kind, addr)
}

func windowDetailCommand(t *testing.T, raw string) runCommand {
	t.Helper()
	return func(_ context.Context, name string, args ...string) error {
		if name != "xcrun" || strings.Join(args[:6], " ") != "devicectl device info details --device "+fixtureUDID {
			t.Fatalf("unexpected read %s %v", name, args)
		}
		return os.WriteFile(args[len(args)-1], []byte(raw), 0600)
	}
}

func TestWindowProbePinsActualWiredAndWirelessTunnels(t *testing.T) {
	for _, row := range []struct {
		system, required, want string
		success                bool
	}{
		{"wired", "wired", "wired", true}, {"wired", "wifi", "", false}, {"wired", "current", "wired", true},
		{"localNetwork", "wifi", "wifi", true}, {"localNetwork", "wired", "", false}, {"localNetwork", "current", "wifi", true},
		{"unknown", "current", "", false},
	} {
		cmd := windowDetailCommand(t, windowDetail(fixtureUDID, row.system, "fd11::1"))
		d, err := windowCheckRoute(t.Context(), fixtureUDID, row.required, cmd)
		if !row.success {
			if err == nil {
				t.Fatalf("accepted mismatched transport %+v", row)
			}
			continue
		}
		if err != nil || d.windowTransport != row.want || d.HardwareHash != HardwareHash(fixtureUDID) {
			t.Fatal(row, d, err)
		}
		s, err := (Driver{}).connection(d)
		if err != nil {
			t.Fatal(err)
		}
		s.ID = "read-session"
		if got, err := s.confirmWindowTransport(t.Context(), cmd); err != nil || got != row.want {
			t.Fatal(got, err)
		}
		mismatches := []string{
			windowDetail(fixtureUDID, row.system, "fd11::2"),
			windowDetail(fixtureUDID, "unknown", "fd11::1"),
			windowDetail("00008030-000E1CE42210402F", row.system, "fd11::1"),
			strings.ReplaceAll(windowDetail(fixtureUDID, row.system, "fd11::1"), `"connected"`, `"disconnected"`),
			strings.ReplaceAll(windowDetail(fixtureUDID, row.system, "fd11::1"), `"paired"`, `"unpaired"`),
			windowDetail(fixtureUDID, row.system, "127.0.0.1"),
		}
		for _, raw := range mismatches {
			if evidence, e := s.confirmWindowTransport(t.Context(), windowDetailCommand(t, raw)); e == nil || evidence != "" {
				t.Fatalf("claimed changed route %q %v", evidence, e)
			}
		}
		if _, err := (Driver{Endpoints: map[string]string{fixtureUDID: "http://127.0.0.1:8100"}}).connection(d); err == nil {
			t.Fatal("loopback claimed the tunnel")
		}
	}
}

func TestWiredPreparationWarmsOnlySelectedUSBDevice(t *testing.T) {
	list := fmt.Sprintf(`{"info":{"outcome":"success"},"result":{"devices":[{"hardwareProperties":{"udid":%q,"platform":"iOS","reality":"physical"},"connectionProperties":{"transportType":"wired","pairingState":"paired","tunnelState":"disconnected"}}]}}`, fixtureUDID)
	devices, e := ParseCoreDeviceDevices([]byte(list))
	if e != nil || len(devices) != 1 || devices[0].Connection != Connected || !devices[0].prepareViaUSB || devices[0].WDAEndpoint != "" || devices[0].coldTunnel {
		t.Fatal(devices, e)
	}
	for _, kind := range []string{"wired", "localNetwork"} {
		infoCount, statusCount := 0, 0
		probe := Driver{Endpoints: map[string]string{fixtureUDID: "http://127.0.0.1:8100"}, transport: testTransport(func(r *http.Request) (*http.Response, error) {
			statusCount++
			if r.Method != "GET" || r.URL.Host != "[fd11::1]:8100" || r.URL.Path != "/status" {
				t.Fatal(r.Method, r.URL)
			}
			w := httptest.NewRecorder()
			sendWDA(w, http.StatusOK, readyWDA)
			return w.Result(), nil
		})}
		findApps := installedWDAInventory(t, `[{"bundleIdentifier":"test.runner.xctrunner"}]`)
		run := func(ctx context.Context, name string, args ...string) error {
			if len(args) > 3 && args[3] == "details" {
				infoCount++
				return windowDetailCommand(t, windowDetail(fixtureUDID, kind, "fd11::1"))(ctx, name, args...)
			}
			if len(args) == 2 && args[0] == "--find" && args[1] == "xcodebuild" {
				return nil
			}
			return findApps(ctx, name, args...)
		}
		err := probe.probeInstalledWDA(t.Context(), devices[0], WDALaunchOptions{BundleID: fixtureInstalledWDA}, run)
		if infoCount != 1 || (kind == "wired" && (err != nil || statusCount != 1)) || (kind == "localNetwork" && (err == nil || statusCount != 0)) {
			t.Fatal(kind, infoCount, statusCount, err)
		}
	}
}

func TestSessionDeviceResolvesTheSameWiredRouteForBusinessWork(t *testing.T) {
	list := fmt.Sprintf(`{"info":{"outcome":"success"},"result":{"devices":[{"hardwareProperties":{"udid":%q,"platform":"iOS","reality":"physical"},"connectionProperties":{"transportType":"wired","pairingState":"paired","tunnelState":"disconnected"}}]}}`, fixtureUDID)
	devices, err := ParseCoreDeviceDevices([]byte(list))
	if err != nil || len(devices) != 1 {
		t.Fatal(devices, err)
	}
	cable := devices[0]
	cable.WDAOptions.BundleID = fixtureInstalledWDA
	driver := Driver{}
	wired := windowDetailCommand(t, windowDetail(fixtureUDID, "wired", "fd11::1"))
	resolved, err := driver.resolveSessionDevice(t.Context(), cable, wired)
	if err != nil || resolved.UDID != cable.UDID || resolved.Model != cable.Model || resolved.WDAOptions != cable.WDAOptions {
		t.Fatal(resolved, err)
	}
	s, bind, err := driver.lifecycleRoute(resolved, resolved.WDAOptions)
	if err != nil || s.base != "http://[fd11::1]:8100" || bind != "fd11::1" {
		t.Fatal(s, bind, err)
	}
	for _, raw := range []string{
		windowDetail(fixtureUDID, "localNetwork", "fd11::1"),
		windowDetail("00008110-1234ABCD5678EEEE", "wired", "fd11::1"),
	} {
		if _, err := driver.resolveSessionDevice(t.Context(), cable, windowDetailCommand(t, raw)); err == nil {
			t.Fatalf("accepted mismatched CoreDevice route %s", raw)
		}
	}
	noRead := func(context.Context, string, ...string) error {
		t.Fatal("unexpected read for a configured or wireless route")
		return nil
	}
	configured := Driver{Endpoints: map[string]string{fixtureUDID: fixtureWDA}}
	existing, err := configured.resolveSessionDevice(t.Context(), cable, noRead)
	if err != nil || existing != cable {
		t.Fatal(existing, err)
	}
	wifi := fixtureDevice()
	if same, err := driver.resolveSessionDevice(t.Context(), wifi, noRead); err != nil || same != wifi {
		t.Fatal(same, err)
	}
}
