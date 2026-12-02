package runner

import (
	"context"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type windowProbeSession struct {
	simulatedSession
	transport string
}

func (s *windowProbeSession) ConfirmWindowTransport(context.Context) (string, error) {
	return s.transport, nil
}

type windowProbeDriver struct {
	buildDriverFixture
	mode string
}

func (d *windowProbeDriver) ForWindowProbe(mode string) Driver { d.mode = mode; return d }

func TestGuidedWindowCheckReportsOnlyTheObservedRoute(t *testing.T) {
	for _, tc := range []struct{ requested, selected, verdict string }{
		{"usb", "wired", "passed"}, {"wifi", "wifi", "passed"}, {"current", "wired", "passed"},
		{"usb", "wifi", "blocked"}, {"wifi", "wired", "blocked"}, {"current", "", "blocked"},
	} {
		window := step("read-window", "assertVisible")
		window.Target = protocol.Locator{Using: "class name", Value: "XCUIElementTypeWindow"}
		j := journal(window)
		j.Assignment.Job.Platform = protocol.IOS
		j.Assignment.Job.CaseID = "ios-wda-check-" + tc.requested
		j.Assignment.Job.RunID = "ios-wda-check-" + strings.Repeat("a", 32)
		device := protocol.Device{Platform: protocol.IOS, ID: j.Assignment.HardwareHash, HardwareHash: j.Assignment.HardwareHash, ConnectionID: j.Assignment.ConnectionID, Connection: "connected"}
		phone := &windowProbeSession{simulatedSession: simulatedSession{state: map[string]string{"XCUIElementTypeWindow": "visible"}}, transport: tc.selected}
		driver := &windowProbeDriver{buildDriverFixture: buildDriverFixture{open: func(launch bool) (Session, error) {
			if launch {
				t.Fatal("read-only probe tried to launch app")
			}
			return phone, nil
		}}}
		cloud := &versionCloudFixture{}
		svc := Service{Store: recoveryStore(t), Cloud: cloud, Drivers: map[string]Driver{protocol.IOS: driver}, AppIDs: map[string]string{protocol.IOS: fixtureApp}}
		final, err := svc.runAssignment(t.Context(), j, device, protocol.LeaseTiming{ServerTime: 1000, LeaseExpiresAt: 31000}, false)
		if err != nil || final.Result == nil || final.Result.Verdict != tc.verdict || len(phone.taps) != 0 || len(phone.finds) != 1 {
			t.Fatal(tc, final.Result, err, phone)
		}
		observed := ""
		for _, ev := range cloud.events {
			if ev.Kind == "step" {
				observed = ev.Transport
			}
		}
		if (tc.verdict == "passed" && observed != tc.selected) || (tc.verdict == "blocked" && (observed != "" || final.Checkpoint != 0)) {
			t.Fatal(tc, cloud.events)
		}
		if tc.requested == "usb" && driver.mode != "wired" {
			t.Fatal(driver.mode)
		}
	}
}
