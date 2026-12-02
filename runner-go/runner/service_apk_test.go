package runner

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type apkCloud struct {
	Cloud
	renewals int
}

func (c *apkCloud) Event(context.Context, protocol.Lease, protocol.Event) error { return nil }

func (c *apkCloud) Renew(context.Context, protocol.Lease) (protocol.LeaseTiming, error) {
	c.renewals++
	now := time.Now().UnixMilli()
	return protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + 30_000}, nil
}

type apkPreparation func(context.Context, protocol.Device, protocol.Job, bool, func(context.Context) error,
	func(context.Context, io.Writer) error, func(string)) error

func (prepare apkPreparation) PrepareUploadedAPK(ctx context.Context, device protocol.Device, job protocol.Job, install bool,
	before func(context.Context) error, download func(context.Context, io.Writer) error, report func(string)) error {
	return prepare(ctx, device, job, install, before, download, report)
}

type apkTestDriver struct{ Driver }

func (apkTestDriver) Open(context.Context, protocol.Device, string, bool) (Session, error) {
	return &simulatedSession{state: map[string]string{"home": "Home"}}, nil
}

func TestAPKInstallReceiptIsPersistedBeforeMutationAndRestrictsResume(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	run := journal(step("home", "assertVisible"))
	run.Assignment.Job.APKID = strings.Repeat("b", 64)
	device := protocol.Device{Platform: protocol.Android, HardwareHash: run.Assignment.HardwareHash,
		ID: run.Assignment.DeviceID, ConnectionID: run.Assignment.ConnectionID, Connection: "connected"}
	api := &apkCloud{}
	calls := 0
	service := Service{
		Store: store, Cloud: api, AppIDs: map[string]string{protocol.Android: fixtureApp},
		Drivers: map[string]Driver{protocol.Android: apkTestDriver{}},
		UploadedAPK: apkPreparation(func(ctx context.Context, _ protocol.Device, _ protocol.Job, install bool,
			before func(context.Context) error, _ func(context.Context, io.Writer) error, _ func(string)) error {
			calls++
			if install != (calls == 1) {
				t.Fatalf("call %d: install = %v", calls, install)
			}
			if !install {
				return nil // The resumed attempt observes the installed APK.
			}
			if err := before(ctx); err != nil {
				t.Fatal(err)
			}
			saved, err := store.Load()
			if err != nil || len(saved) != 1 || !saved[0].InstallStarted || api.renewals != 1 {
				t.Fatalf("install started without a durable receipt and fresh lease: %v, %v", saved, err)
			}
			return errors.New("connection lost after install request")
		}),
	}
	start := time.Now().UnixMilli()
	lease := protocol.LeaseTiming{ServerTime: start, LeaseExpiresAt: start + 30_000}
	finished, err := service.runAssignment(context.Background(), run, device, lease, false)
	if err != nil || finished.Result == nil || finished.Result.Verdict != "needs-review" {
		t.Fatalf("uncertain install = %v, %v", finished.Result, err)
	}
	// Recover the same state as a power loss before the result reached disk.
	finished.Result = nil
	finished, err = service.runAssignment(context.Background(), finished, device, lease, true)
	if err != nil || finished.Result == nil || finished.Result.Verdict != "passed" || calls != 2 {
		t.Fatalf("resumed install = %v, %v, calls %d", finished.Result, err, calls)
	}
}
