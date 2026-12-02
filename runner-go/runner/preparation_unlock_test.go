package runner

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type preparationProbe struct {
	key         string
	full, route int
	err         error
}

func TestHelperFailureInvalidatesOnlyTheAffectedCaseStep(t *testing.T) {
	j := journal(step("save", "assertVisible"))
	j.Result = &protocol.Result{Verdict: "blocked", StepID: "save"}
	j.Events = []protocol.Event{{StepID: "first", Diagnostic: &protocol.Diagnostic{Component: "uiautomator2", Code: "session-lost"}}}
	if failedToolCheck(j) {
		t.Fatal("a recovered earlier step invalidated the helper")
	}
	j.Events[0].StepID = "save"
	if !failedToolCheck(j) {
		t.Fatal("an unresolved helper failure was cached as ready")
	}
	j.Result.Verdict = "failed"
	if failedToolCheck(j) {
		t.Fatal("a product failure invalidated the helper")
	}
}

func (p *preparationProbe) PreparationKey(protocol.Device) string        { return p.key }
func (p *preparationProbe) Probe(context.Context, protocol.Device) error { p.route++; return p.err }
func (p *preparationProbe) ProbeTools(context.Context, protocol.Device, func(string)) error {
	p.full++
	return p.err
}

func TestPreparationReceiptFollowsHardwareAndRequiredTools(t *testing.T) {
	ctx := t.Context()
	p := &preparationProbe{key: "helper-1"}
	store := recoveryStore(t)
	d := protocol.Device{ID: strings.Repeat("a", 64), HardwareHash: strings.Repeat("a", 64), Connection: "connected", ConnectionID: "wifi:101"}
	saved := devicePreparation{}
	request := func(want bool) {
		t.Helper()
		if got := reconcilePreparation(&d, saved, false, true, p.key); got != want {
			t.Fatalf("request=%v, want %v, receipt=%+v", got, want, saved)
		}
	}
	request(true)
	saved = probePreparation(ctx, d, p, saved, false, nil)
	if saved.Readiness != "ready" || !saved.ToolsVerified {
		t.Fatal(saved)
	}
	if err := store.savePreparation(d.ID, saved); err != nil {
		t.Fatal(err)
	}
	receipts, err := store.loadPreparations()
	if err != nil {
		t.Fatal(err)
	}
	saved = receipts[d.ID]
	request(false)
	d.ConnectionID = "usb"
	request(true)
	saved = probePreparation(ctx, d, p, saved, false, nil)
	request(false)
	if p.full != 1 || p.route != 1 {
		t.Fatalf("unchanged tools: full %d, route %d", p.full, p.route)
	}
	p.key = "helper-2"
	request(true)
	if reconcilePreparation(&d, saved, false, false, p.key) {
		t.Fatal("changed helper checked while case owns phone")
	}
	p.err = errors.Join(errors.New("等待安装确认"), ErrPreparationRetry)
	saved = probePreparation(ctx, d, p, saved, false, nil)
	if saved.ToolsVerified || saved.Readiness != "blocked" || saved.RetryAt <= time.Now().UnixMilli() {
		t.Fatal(saved)
	}
	request(false)
	saved.RetryAt = time.Now().Add(-time.Second).UnixMilli()
	request(true)
	p.err = nil
	saved = probePreparation(ctx, d, p, saved, false, nil)
	request(false)
	if !saved.ToolsVerified || saved.RetryAt != 0 || p.full != 3 || p.route != 1 {
		t.Fatal(saved, p.full, p.route)
	}
	d.ID = strings.Repeat("b", 64)
	d.HardwareHash = d.ID
	saved = receipts[d.ID]
	request(true)
	// Receipts written before tools were checked cannot attest a successful read.
	saved = devicePreparation{Readiness: "ready", ConnectionID: d.ConnectionID, checked: true}
	request(true)
}

func TestBlockedPreparationRetriesOnceAfterConfirmedReconnect(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		t.Run(platform, func(t *testing.T) {
			phone := protocol.Device{ID: "phone", HardwareHash: "phone", Platform: platform, ConnectionID: "same-route", Connection: "connected"}
			blocked := devicePreparation{ConnectionID: phone.ConnectionID, Readiness: "blocked", Detail: "context deadline exceeded", checked: true}
			prepared := map[string]devicePreparation{phone.ID: blocked}
			check := func(want bool) {
				t.Helper()
				if got := reconcilePreparation(&phone, prepared[phone.ID], false, true, ""); got != want {
					t.Fatalf("requested check = %v, want %v", got, want)
				}
			}
			invalidateOfflinePreparations(nil, prepared) // A failed scan supplies no offline observation.
			check(false)
			phone.Connection = "offline"
			invalidateOfflinePreparations([]protocol.Device{phone}, prepared)
			check(false)
			phone.Connection = "connected"
			check(true)
			prepared[phone.ID] = blocked // The granted check failed again.
			check(false)
		})
	}
}

func TestBlockedWirelessProbeDoesNotSuppressProbeOnUSB(t *testing.T) {
	device := protocol.Device{ID: "phone", HardwareHash: "phone", ConnectionID: "usb", Connection: "connected"}
	old := devicePreparation{ConnectionID: "wifi", Readiness: "blocked", checked: true}
	if !reconcilePreparation(&device, old, false, true, "") || device.VerificationPhase != "checking" {
		t.Fatal("expected a new preparation check after moving to USB")
	}
}

func TestUnlockPreparationRechecksWithFreshPlatformEvidence(t *testing.T) {
	now := time.Now()
	yes, no := true, false
	for _, tc := range []struct {
		name, platform string
		screen         protocol.Screen
		age            time.Duration
		want           bool
	}{
		{"Android ready", protocol.Android, protocol.Screen{Lock: "unlocked", Display: "on"}, 0, true},
		{"Android display unknown", protocol.Android, protocol.Screen{Lock: "unlocked", Display: "unknown"}, 0, false},
		{"Android screen off", protocol.Android, protocol.Screen{Lock: "unlocked", Display: "off"}, 0, false},
		{"Android lock unknown", protocol.Android, protocol.Screen{Lock: "unknown", Display: "on"}, 0, false},
		{"iOS idle without WDA", protocol.IOS, protocol.Screen{Lock: "unknown", Display: "unknown", PasscodeRequired: &no}, 0, true},
		{"iOS unlocked by WDA", protocol.IOS, protocol.Screen{Lock: "unlocked", Display: "unknown"}, 0, true},
		{"iOS still requires password", protocol.IOS, protocol.Screen{Lock: "unlocked", PasscodeRequired: &yes}, 0, false},
		{"iOS keyguard still locked", protocol.IOS, protocol.Screen{Lock: "locked", PasscodeRequired: &no}, 0, false},
		{"iOS first unlock pending", protocol.IOS, protocol.Screen{Lock: "unknown", PasscodeRequired: &no, UnlockedSinceBoot: &no}, 0, false},
		{"iOS unknown", protocol.IOS, protocol.Screen{Lock: "unknown"}, 0, false},
		{"expired Android observation", protocol.Android, protocol.Screen{Lock: "unlocked", Display: "on"}, time.Minute, false},
		{"future Android observation", protocol.Android, protocol.Screen{Lock: "unlocked", Display: "on"}, -time.Minute, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.screen.ObservedAt = now.Add(-tc.age).UnixMilli()
			d := protocol.Device{ID: "phone", HardwareHash: "phone", ConnectionID: "transport", Connection: "connected", Platform: tc.platform, Screen: &tc.screen}
			receipt := devicePreparation{ConnectionID: "transport", Readiness: "blocked", WaitingForUnlock: true}
			if got := reconcilePreparation(&d, receipt, false, true, ""); got != tc.want {
				t.Fatalf("requested recheck = %v, want %v", got, tc.want)
			}
		})
	}
}
