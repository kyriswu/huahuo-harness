package runner

import (
	"context"
	"errors"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const restoreToken = "392da001-1d1b-4bae-a731-afccd3137131"

type testAwakeCloud struct {
	Cloud
	allow, renewed bool
	requests       []protocol.ScreenRestoreRequest
	claimed        []string
	results        int
}

func (c *testAwakeCloud) Renew(context.Context, protocol.Lease) (protocol.LeaseTiming, error) {
	c.renewed = true
	return protocol.LeaseTiming{ServerTime: 1_000, LeaseExpiresAt: 31_000}, nil
}

func (c *testAwakeCloud) ScreenRestore(_ context.Context, req protocol.ScreenRestoreRequest) (protocol.ScreenRestoreReply, error) {
	c.requests = append(c.requests, req)
	if req.ReleaseToken != "" {
		return protocol.ScreenRestoreReply{OK: true}, nil
	}
	if c.allow {
		return protocol.ScreenRestoreReply{Token: restoreToken}, nil
	}
	return protocol.ScreenRestoreReply{}, errors.New("device already owned")
}

func (c *testAwakeCloud) Result(context.Context, protocol.Lease, protocol.Result) error {
	c.results++
	return nil
}

func (c *testAwakeCloud) Claim(_ context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	c.claimed = append(c.claimed, req.HardwareHashes...)
	return protocol.ClaimReply{}, nil
}

type testAwakeDriver struct {
	Driver
	change       ScreenAwakeChange
	writes       int
	beforeApply  func()
	restoredFrom string
}

func (d *testAwakeDriver) PrepareAwake(context.Context, protocol.Device) (*ScreenAwakeChange, error) {
	return &d.change, nil
}
func (d *testAwakeDriver) ApplyAwake(context.Context, protocol.Device, ScreenAwakeChange) (bool, error) {
	d.beforeApply()
	// The response can be lost even after the provider accepted a write.
	return false, errors.New("response lost")
}
func (d *testAwakeDriver) RestoreAwake(_ context.Context, device protocol.Device, _ ScreenAwakeChange) (bool, error) {
	d.writes++
	d.restoredFrom = device.ConnectionID
	return true, nil
}

func TestAwakeRestoreAfterOfflineAndDeniedGrantRetainsOriginalAcrossRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store, err := NewJournalStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	j := journal(step("home", "assertVisible"))
	runID, hardware := j.Assignment.Job.RunID, j.Assignment.HardwareHash
	device := protocol.Device{ID: hardware, HardwareHash: hardware, Platform: protocol.Android,
		ConnectionID: "wireless-2", Connection: "connected", Readiness: "ready"}
	cloud := &testAwakeCloud{}
	driver := &testAwakeDriver{change: ScreenAwakeChange{UserID: "0", Applied: awakeAppliedMS}}
	driver.beforeApply = func() {
		loaded, err := store.Load()
		if err != nil || len(loaded) != 1 || loaded[0].Awake == nil || !cloud.renewed {
			t.Fatalf("applied without fresh lease and durable original: %+v, %v", loaded, err)
		}
	}
	s := Service{Cloud: cloud, Store: store, Drivers: map[string]Driver{protocol.Android: driver}}
	if err := s.enableAwake(ctx, &j, device, driver); err != nil || j.Awake == nil || j.Awake.Applied {
		t.Fatalf("ambiguous apply discarded receipt: %+v %v", j.Awake, err)
	}
	j.Result = &protocol.Result{Verdict: "passed", Message: "done"}
	if err := store.Save(&j); err != nil {
		t.Fatal(err)
	}
	active := map[string]Journal{runID: j}
	inventory := map[string]protocol.Device{hardware: device}
	if err := s.reportFinished(ctx, active, map[string]int{}, map[string]bool{}, nil); err != nil || cloud.results != 1 || len(active) != 1 {
		t.Fatalf("result upload removed cleanup journal: %v", err)
	}
	if err := s.restoreFinishedAwake(ctx, active, nil, nil); err != nil || len(cloud.requests) != 0 {
		t.Fatalf("offline cleanup attempted: %v", err)
	}
	if err := s.restoreFinishedAwake(ctx, active, inventory, nil); err != nil || len(cloud.requests) != 1 || driver.writes != 0 {
		t.Fatalf("denied grant was not safe: %v", err)
	}
	s.claim(ctx, inventory, occupiedHardware(active, nil))
	if len(cloud.claimed) != 0 {
		t.Fatal("offered a phone with a pending timeout restore")
	}
	s.Store, err = NewJournalStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := s.Store.Load()
	if err != nil || len(loaded) != 1 || loaded[0].Awake == nil {
		t.Fatalf("restart lost receipt: %+v %v", loaded, err)
	}
	active[runID] = loaded[0]
	if err := s.restoreFinishedAwake(ctx, active, inventory, nil); err != nil || driver.writes != 0 {
		t.Fatalf("restart wrote with denied grant: %v", err)
	}
	cloud.allow = true
	if err := s.restoreFinishedAwake(ctx, active, inventory, nil); err != nil || driver.writes != 1 || active[runID].Awake != nil ||
		driver.restoredFrom != "wireless-2" || cloud.requests[len(cloud.requests)-1].ReleaseToken != restoreToken {
		t.Fatalf("authorized restore was not durable and released: writes=%d, err=%v", driver.writes, err)
	}
	loaded, err = s.Store.Load()
	if err != nil || len(loaded) != 1 || loaded[0].Awake != nil {
		t.Fatalf("completed cleanup was not journaled: %+v %v", loaded, err)
	}
}

func TestAwakeReviewUsesOriginalDeadlineAndSkipsUnfinishedHandoff(t *testing.T) {
	ctx := context.Background()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	j := journal(step("human", "handoff"))
	runID, hardware := j.Assignment.Job.RunID, j.Assignment.HardwareHash
	j.Awake = &ScreenAwakeReceipt{Change: ScreenAwakeChange{UserID: "0", Applied: awakeAppliedMS}}
	j.HandoffUntil = time.Now().Add(time.Minute).UnixMilli()
	active := map[string]Journal{runID: j}
	cloud := &testAwakeCloud{allow: true}
	driver := &testAwakeDriver{}
	s := Service{Cloud: cloud, Store: store, Drivers: map[string]Driver{protocol.Android: driver}}
	device := protocol.Device{ID: hardware, HardwareHash: hardware, Platform: protocol.Android, ConnectionID: "wireless-2", Connection: "connected"}
	inventory := map[string]protocol.Device{hardware: device}
	if err := s.restoreFinishedAwake(ctx, active, inventory, nil); err != nil || len(cloud.requests) != 0 {
		t.Fatalf("restored during handoff: %v", err)
	}
	j.Result = &protocol.Result{Verdict: "needs-review", Message: "review"}
	active[runID] = j
	if err := s.restoreFinishedAwake(ctx, active, inventory, nil); err != nil || active[runID].Awake.ReviewUntil == 0 || driver.writes != 0 {
		t.Fatalf("review wait was not durable: %v", err)
	}
	deadline := active[runID].Awake.ReviewUntil
	if err := s.restoreFinishedAwake(ctx, active, inventory, nil); err != nil || active[runID].Awake.ReviewUntil != deadline {
		t.Fatalf("review deadline moved: %v", err)
	}
	if err := s.restoreFinishedAwake(ctx, active, inventory, []string{runID}); err != nil || driver.writes != 1 {
		t.Fatalf("review acknowledgment did not release restore: %v", err)
	}
}
