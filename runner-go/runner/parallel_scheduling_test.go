package runner

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// The loop's wakeup channel lets these tests drive actual heartbeat rounds
// without sleeping through the idle polling interval.
type prepQueueCloud struct {
	parallelTestCloud
	wake                 *UpdateDrain
	pending              []protocol.Preparation
	denied               string
	attempts             []string
	probesSinceHeartbeat atomic.Int32
	mostProbes           int
	lostAck              bool
	done                 chan struct{}
}

func (c *prepQueueCloud) Heartbeat(_ context.Context, hb protocol.Heartbeat) (protocol.HeartbeatReply, error) {
	c.mostProbes = max(c.mostProbes, int(c.probesSinceHeartbeat.Swap(0)))
	c.wake.notify()
	if len(hb.PreparedRequests) > 0 && !c.lostAck {
		c.lostAck = true
		return protocol.HeartbeatReply{}, errors.New("lost heartbeat acknowledgment")
	}
	for _, ack := range hb.PreparedRequests {
		c.pending = slices.DeleteFunc(c.pending, func(p protocol.Preparation) bool { return p == ack })
	}
	reply := protocol.HeartbeatReply{Preparations: slices.Clone(c.pending)}
	for _, d := range hb.Devices {
		if d.VerificationPhase == "checking" {
			c.attempts = append(c.attempts, d.ID)
			if d.ID != c.denied {
				reply.RecheckDeviceID = d.ID
			}
		}
	}
	return reply, nil
}

type prepQueueDriver struct {
	Driver
	phones  []protocol.Device
	onProbe func(protocol.Device)
}

func (d prepQueueDriver) Discover(context.Context) ([]protocol.Device, error) {
	return slices.Clone(d.phones), nil
}

func (d prepQueueDriver) Probe(_ context.Context, phone protocol.Device) error {
	d.onProbe(phone)
	return nil
}

func TestPreparationRoundsRotateDeniedPhoneAndBoundSlowProbes(t *testing.T) {
	store := recoveryStore(t)
	drain := NewUpdateDrain()
	c := &prepQueueCloud{wake: drain, done: make(chan struct{})}
	d := prepQueueDriver{}
	counts := make(map[string]int)
	for i := 1; i <= 8; i++ {
		id := fmt.Sprintf("%064x", i)
		phone := protocol.Device{ID: id, HardwareHash: id, ConnectionID: fmt.Sprint("usb-", i), Connection: "connected", Readiness: "unverified"}
		d.phones = append(d.phones, phone)
		if i <= 2 {
			if err := store.savePreparation(id, devicePreparation{ConnectionID: phone.ConnectionID, Readiness: "ready"}); err != nil {
				t.Fatal(err)
			}
		} else {
			c.pending = append(c.pending, protocol.Preparation{DeviceID: id, RequestID: fmt.Sprint("check-", i)})
		}
	}
	c.denied = d.phones[0].ID
	d.onProbe = func(phone protocol.Device) {
		c.probesSinceHeartbeat.Add(1)
		counts[phone.ID]++
		if len(counts) == 7 {
			select {
			case <-c.done:
			default:
				close(c.done)
			}
		}
	}
	s := Service{Store: store, Cloud: c, UpdateDrain: drain, Drivers: map[string]Driver{protocol.Android: d}}
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	stopped := make(chan error, 1)
	go func() { stopped <- s.Run(ctx) }()
	select {
	case <-c.done:
	case <-ctx.Done():
	}
	cancel()
	if err := awaitDrainTest(t, stopped); err != nil {
		t.Fatal(err)
	}
	if len(counts) != 7 || counts[c.denied] != 0 || !slices.Contains(c.attempts, d.phones[1].ID) || !c.lostAck || c.mostProbes > 1 {
		t.Fatalf("checks %v, requests %v, max probes per heartbeat %d, retried acknowledgment %v", counts, c.attempts, c.mostProbes, c.lostAck)
	}
	for device, count := range counts {
		if count != 1 {
			t.Fatalf("%s checked %d times", device, count)
		}
	}
}

type slowResultCloud struct {
	parallelTestCloud
	slowID           string
	started, release chan struct{}
	renewed          chan struct{}
	mu               sync.Mutex
	receipts         map[string]map[int]int
	shortLease       time.Duration
}

type waitingInstaller struct {
	prepQueueDriver
	release chan struct{}
}

func (*waitingInstaller) PreparationKey(protocol.Device) string { return "signed-helper-1" }
func (d *waitingInstaller) ProbeTools(ctx context.Context, _ protocol.Device, hint func(string)) error {
	hint("请在这台手机上确认安装测试助手")
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-d.release:
		return nil
	}
}

type waitingInstallCloud struct {
	parallelTestCloud
	id                string
	promptSeen, ready bool
}

func (c *waitingInstallCloud) Heartbeat(_ context.Context, hb protocol.Heartbeat) (protocol.HeartbeatReply, error) {
	reply := protocol.HeartbeatReply{}
	for _, d := range hb.Devices {
		if d.ID != c.id {
			continue
		}
		if d.VerificationPhase == "checking" {
			reply.RecheckDeviceID = d.ID
		}
		c.promptSeen = c.promptSeen || d.Detail == "请在这台手机上确认安装测试助手"
		c.ready = d.Readiness == "ready"
	}
	return reply, nil
}
func (c *waitingInstallCloud) Claim(ctx context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	if !c.promptSeen {
		return protocol.ClaimReply{}, nil
	}
	return c.parallelTestCloud.Claim(ctx, req)
}

func TestOtherPhoneCompletesWhileInstallerAwaitsApproval(t *testing.T) {
	first := journal(step("home", "assertVisible")).Assignment
	other := first
	other.DeviceID = strings.Repeat("b", 64)
	other.HardwareHash, other.ConnectionID, other.Job.RunID, other.Job.Platform = other.DeviceID, "ios-usb", "parallel-with-install", protocol.IOS
	d := &waitingInstaller{release: make(chan struct{}), prepQueueDriver: prepQueueDriver{phones: []protocol.Device{{
		ID: first.DeviceID, HardwareHash: first.HardwareHash, ConnectionID: first.ConnectionID, Connection: "connected",
	}}}}
	otherPhone := protocol.Device{ID: other.DeviceID, HardwareHash: other.DeviceID, ConnectionID: other.ConnectionID, Connection: "connected", Readiness: "ready"}
	c := &waitingInstallCloud{id: first.DeviceID, parallelTestCloud: parallelTestCloud{queue: []protocol.Assignment{other}, reports: make(chan string, 1)}}
	store := recoveryStore(t)
	s := Service{Store: store, Cloud: c, AppIDs: map[string]string{protocol.IOS: fixtureApp}, Drivers: map[string]Driver{
		protocol.Android: d, protocol.IOS: drainTestDriver{otherPhone, &simulatedSession{state: map[string]string{"home": "Home"}}},
	}}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := awaitDrainTest(t, done); err != nil {
			t.Error(err)
		}
	})
	if got := awaitDrainTest(t, c.reports); got != other.Job.RunID+"/passed" {
		t.Fatal(got)
	}
	close(d.release)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		records, err := store.loadPreparations()
		if err == nil && records[first.DeviceID].ToolsVerified {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("approval did not automatically finish the first device's check")
}

func (c *slowResultCloud) Claim(ctx context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	reply, err := c.parallelTestCloud.Claim(ctx, req)
	if reply.Assignment != nil {
		reply.Assignment.LeaseExpiresAt = reply.ServerTime + c.shortLease.Milliseconds()
	}
	return reply, err
}

func (c *slowResultCloud) Renew(_ context.Context, l protocol.Lease) (protocol.LeaseTiming, error) {
	if l.RunID == c.slowID {
		select {
		case c.renewed <- struct{}{}:
		default:
		}
	}
	now := time.Now().UnixMilli()
	return protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + c.shortLease.Milliseconds()}, nil
}

func (c *slowResultCloud) Event(_ context.Context, l protocol.Lease, e protocol.Event) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.receipts[l.RunID] == nil {
		c.receipts[l.RunID] = map[int]int{}
	}
	c.receipts[l.RunID][e.Sequence]++
	return nil
}

func (c *slowResultCloud) Result(ctx context.Context, l protocol.Lease, r protocol.Result) error {
	if l.RunID == c.slowID {
		close(c.started)
		select {
		case <-c.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return c.parallelTestCloud.Result(ctx, l, r)
}

func TestConcurrentResultsStayLeasedUntilAcceptedAndReuseEvidence(t *testing.T) {
	first := journal(step("home", "assertVisible")).Assignment
	second := first
	second.Job.RunID, second.Job.Platform = "other-phone", protocol.IOS
	second.HardwareHash, second.ConnectionID = strings.Repeat("b", 64), "ios-usb"
	second.DeviceID = second.HardwareHash
	c := &slowResultCloud{parallelTestCloud: parallelTestCloud{queue: []protocol.Assignment{first, second}, reports: make(chan string, 8)}, slowID: first.Job.RunID,
		started: make(chan struct{}), release: make(chan struct{}), renewed: make(chan struct{}, 1), shortLease: 500 * time.Millisecond, receipts: map[string]map[int]int{}}
	drivers := map[string]Driver{}
	for _, a := range []protocol.Assignment{first, second} {
		phone := protocol.Device{ID: a.DeviceID, HardwareHash: a.HardwareHash, ConnectionID: a.ConnectionID, Connection: "connected", Readiness: "ready"}
		drivers[a.Job.Platform] = drainTestDriver{phone, &simulatedSession{state: map[string]string{"home": "Home"}}}
	}
	s := Service{Store: recoveryStore(t), Cloud: c, Drivers: drivers, AppIDs: map[string]string{protocol.Android: fixtureApp, protocol.IOS: fixtureApp}}
	ctx, stop := context.WithCancel(t.Context())
	ended := make(chan error, 1)
	go func() { ended <- s.Run(ctx) }()
	defer func() {
		stop()
		if err := awaitDrainTest(t, ended); err != nil {
			t.Error(err)
		}
	}()
	awaitDrainTest(t, c.started)
	if got := awaitDrainTest(t, c.reports); got != second.Job.RunID+"/passed" {
		t.Fatal(got)
	}
	// Hold the result across the original lease expiry. Require two renewals
	// while it is still unacknowledged before releasing the cloud response.
	awaitDrainTest(t, c.renewed)
	awaitDrainTest(t, c.renewed)
	close(c.release)
	if got := awaitDrainTest(t, c.reports); got != first.Job.RunID+"/passed" {
		t.Fatal(got)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, a := range []protocol.Assignment{first, second} {
		if len(c.receipts[a.Job.RunID]) < 2 {
			t.Fatal("missing evidence", a.Job.RunID, c.receipts)
		}
		for seq, n := range c.receipts[a.Job.RunID] {
			if n != 1 {
				t.Fatalf("%s receipt %d posted %d times", a.Job.RunID, seq, n)
			}
		}
	}
}

func TestUpdatePreservesAcceptedReviewAndSafeDisconnectedCheckpoint(t *testing.T) {
	store := recoveryStore(t)
	review := journal(step("home", "assertVisible"))
	review.Result = &protocol.Result{Verdict: "needs-review", Message: "needs review"}
	paused := journal(step("read", "assertVisible"))
	paused.Assignment.Job.RunID = "other-read"
	paused.Assignment.HardwareHash = strings.Repeat("b", 64)
	paused.Assignment.DeviceID = paused.Assignment.HardwareHash
	paused.PausedFor = "disconnected"
	for _, j := range []Journal{review, paused} {
		if err := store.Save(&j); err != nil {
			t.Fatal(err)
		}
	}
	c := &parallelTestCloud{reports: make(chan string, 2)}
	drain := NewUpdateDrain()
	ready, release, ok := drain.Reserve()
	if !ok {
		t.Fatal("reservation failed")
	}
	defer release()
	ctx, cancel := context.WithCancel(t.Context())
	s := Service{Store: store, Cloud: c, UpdateDrain: drain}
	ended := make(chan error, 1)
	go func() { ended <- s.Run(ctx) }()
	defer func() {
		cancel()
		if err := awaitDrainTest(t, ended); err != nil {
			t.Error(err)
		}
	}()
	if result := awaitDrainTest(t, c.reports); result != review.Assignment.Job.RunID+"/needs-review" {
		t.Fatal(result)
	}
	awaitDrainTest(t, ready)
	saved, err := store.Load()
	if err != nil || len(saved) != 2 {
		t.Fatalf("journals after update reservation: %v, %v", saved, err)
	}
	for _, j := range saved {
		if j.Assignment.Job.RunID == paused.Assignment.Job.RunID && (j.PausedFor != "disconnected" || j.Checkpoint != paused.Checkpoint) {
			t.Fatal("lost original checkpoint", j)
		}
	}
}

func TestSlowRecoveredReportDoesNotPreventOtherPhoneStarting(t *testing.T) {
	store := recoveryStore(t)
	old := journal(step("read", "assertVisible"))
	old.Result = &protocol.Result{Verdict: "needs-review", Message: "saved before restart"}
	if err := store.Save(&old); err != nil {
		t.Fatal(err)
	}
	newJob := journal(step("home", "assertVisible")).Assignment
	newJob.Job.RunID = "other-phone"
	newJob.HardwareHash = strings.Repeat("b", 64)
	newJob.DeviceID = newJob.HardwareHash
	c := &slowResultCloud{parallelTestCloud: parallelTestCloud{queue: []protocol.Assignment{newJob}, reports: make(chan string, 4)},
		slowID: old.Assignment.Job.RunID, started: make(chan struct{}), release: make(chan struct{}), shortLease: 30 * time.Second, receipts: map[string]map[int]int{}}
	d := protocol.Device{ID: newJob.DeviceID, HardwareHash: newJob.HardwareHash, Connection: "connected", ConnectionID: newJob.ConnectionID, Readiness: "ready"}
	s := Service{Store: store, Cloud: c, Drivers: map[string]Driver{protocol.Android: drainTestDriver{d, &simulatedSession{state: map[string]string{"home": "Home"}}}}, AppIDs: map[string]string{protocol.Android: fixtureApp}}
	ctx, stop := context.WithCancel(t.Context())
	ended := make(chan error, 1)
	go func() { ended <- s.Run(ctx) }()
	defer func() {
		stop()
		if err := awaitDrainTest(t, ended); err != nil {
			t.Error(err)
		}
	}()
	awaitDrainTest(t, c.started)
	if got := awaitDrainTest(t, c.reports); got != newJob.Job.RunID+"/passed" {
		t.Fatal(got)
	}
	close(c.release)
	if got := awaitDrainTest(t, c.reports); got != old.Assignment.Job.RunID+"/needs-review" {
		t.Fatal(got)
	}
}

func TestAwakeRestoreRoundsSkipPastDeniedPhone(t *testing.T) {
	c := &testAwakeCloud{}
	driver := &testAwakeDriver{}
	s := Service{Cloud: c, Store: recoveryStore(t), Drivers: map[string]Driver{protocol.Android: driver}}
	active := make(map[string]Journal)
	devices := make(map[string]protocol.Device)
	for i := range 3 {
		j := journal(step("home", "assertVisible"))
		id := fmt.Sprintf("%064x", i+1)
		j.Assignment.Job.RunID = fmt.Sprint("run-", i)
		j.Assignment.HardwareHash, j.Assignment.DeviceID = id, id
		j.Result = &protocol.Result{Verdict: "passed"}
		j.Awake = &ScreenAwakeReceipt{Change: ScreenAwakeChange{UserID: "0", Applied: awakeAppliedMS}}
		active[j.Assignment.Job.RunID] = j
		devices[id] = protocol.Device{ID: id, HardwareHash: id, Platform: protocol.Android, ConnectionID: "usb", Connection: "connected"}
	}
	for i := range 3 {
		if err := s.restoreFinishedAwake(t.Context(), active, devices, nil); err != nil {
			t.Fatal(err)
		}
		if len(c.requests) != i+1 || c.requests[i].RunID != fmt.Sprint("run-", i) {
			t.Fatal("restore attempts", c.requests)
		}
	}
}

type checkpointBacklogCloud struct {
	parallelTestCloud
	entered chan string
	unblock chan struct{}
	admit   atomic.Bool
}

func (c *checkpointBacklogCloud) Claim(ctx context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	if !c.admit.Load() {
		return protocol.ClaimReply{}, nil
	}
	return c.parallelTestCloud.Claim(ctx, req)
}

func (c *checkpointBacklogCloud) Reconnect(ctx context.Context, l protocol.Lease, _ string) (protocol.LeaseTiming, error) {
	select {
	case c.entered <- l.RunID:
	case <-ctx.Done():
		return protocol.LeaseTiming{}, ctx.Err()
	}
	select {
	case <-c.unblock:
		return protocol.LeaseTiming{}, errors.New("unavailable device route")
	case <-ctx.Done():
		return protocol.LeaseTiming{}, ctx.Err()
	}
}

func (d prepQueueDriver) Open(context.Context, protocol.Device, string, bool) (Session, error) {
	return &simulatedSession{state: map[string]string{"home": "Home"}}, nil
}

func TestBusyCheckpointRecoveryLeavesHeartbeatAndFreshClaimsAvailable(t *testing.T) {
	store := recoveryStore(t)
	d := prepQueueDriver{}
	drain := NewUpdateDrain()
	c := &checkpointBacklogCloud{parallelTestCloud: parallelTestCloud{reports: make(chan string, 4)}, entered: make(chan string, 8),
		unblock: make(chan struct{})}
	for i := range 5 {
		id := fmt.Sprintf("%064x", i+1)
		j := journal(step("home", "assertVisible"))
		j.Assignment.Job.RunID = fmt.Sprint("run-", i)
		j.Assignment.HardwareHash, j.Assignment.DeviceID = id, id
		j.Assignment.ConnectionID = fmt.Sprint("usb-", i)
		d.phones = append(d.phones, protocol.Device{ID: id, HardwareHash: id, Platform: protocol.Android, ConnectionID: j.Assignment.ConnectionID, Connection: "connected", Readiness: "ready"})
		if i < 4 {
			j.PausedFor = "disconnected"
			if err := store.Save(&j); err != nil {
				t.Fatal(err)
			}
		} else {
			c.queue = []protocol.Assignment{j.Assignment}
		}
	}
	s := Service{Cloud: c, Store: store, UpdateDrain: drain, Drivers: map[string]Driver{protocol.Android: d}, AppIDs: map[string]string{protocol.Android: fixtureApp}}
	ctx, stop := context.WithCancel(t.Context())
	ended := make(chan error, 1)
	go func() { ended <- s.Run(ctx) }()
	defer func() {
		stop()
		if err := awaitDrainTest(t, ended); err != nil {
			t.Error(err)
		}
	}()
	first, second := awaitDrainTest(t, c.entered), awaitDrainTest(t, c.entered)
	c.admit.Store(true)
	drain.notify() // A new heartbeat can claim while both old routes are stalled.
	if got := awaitDrainTest(t, c.reports); got != "run-4/passed" {
		t.Fatal(got)
	}
	select {
	case got := <-c.entered:
		t.Fatal("recovery admission was unbounded", got)
	default:
	}
	c.unblock <- struct{}{}
	if next := awaitDrainTest(t, c.entered); next == first || next == second {
		t.Fatalf("repeated %s before another pending phone", next)
	}
}

func TestAcceptedTerminalCanDrainWhileCloudIsUnavailable(t *testing.T) {
	for _, v := range []string{"passed", "failed", "blocked", "needs-review"} {
		j := journal(step("read", "assertVisible"))
		j.Result = &protocol.Result{Verdict: v}
		active := map[string]Journal{j.Assignment.Job.RunID: j}
		if canDrain(nil, active, nil) || !canDrain(nil, active, map[string]bool{j.Assignment.Job.RunID: true}) {
			t.Fatal("incorrect drain without an active worker", v)
		}
	}
}

func TestPendingOfferCanDrainOnlyAfterWorkerStops(t *testing.T) {
	j := journal(step("read", "assertVisible"))
	j.Assignment.ClaimRequestID = "unstarted-offer"
	active := map[string]Journal{j.Assignment.Job.RunID: j}
	if !canDrain(nil, active, nil) || canDrain(map[string]bool{j.Assignment.HardwareHash: true}, active, nil) {
		t.Fatal("a persisted offer can be recovered on update, an active worker must finish first")
	}
}

func TestBacklogOfHeldRunsFitsHeartbeatAndIncludesLastReview(t *testing.T) {
	active := map[string]Journal{}
	for i := range 35 {
		active[fmt.Sprintf("held-%02d", i)] = Journal{ResumeID: "resume"}
	}
	first := heldRunsForHeartbeat(active, "")
	if len(first) != 32 || first[31] != "held-31" {
		t.Fatal(first)
	}
	second := heldRunsForHeartbeat(active, first[31])
	if len(second) != 32 || second[0] != "held-32" || !slices.Contains(second, "held-34") {
		t.Fatal(second)
	}
}

func TestWaitingForOldWorkerDoesNotDelayThirdPhone(t *testing.T) {
	c := &parallelTestCloud{}
	s := Service{Cloud: c}
	inventory := map[string]protocol.Device{}
	for _, name := range []string{"b", "c"} {
		a := journal(step("read", "assertVisible")).Assignment
		a.Job.RunID = "run-" + name
		a.HardwareHash = strings.Repeat(name, 64)
		a.DeviceID, a.ConnectionID = a.HardwareHash, "usb-"+name
		c.queue = append(c.queue, a)
		inventory[a.DeviceID] = protocol.Device{ID: a.DeviceID, HardwareHash: a.HardwareHash, Platform: a.Job.Platform,
			ConnectionID: a.ConnectionID, Connection: "connected", Readiness: "ready"}
	}
	var admitted []string
	start := func(j Journal, _ protocol.LeaseTiming, _ protocol.Device, _ bool) error {
		if j.Assignment.Job.RunID == "run-b" {
			return errRunInProgress
		}
		admitted = append(admitted, j.Assignment.Job.RunID)
		return nil
	}
	if err := s.schedule(t.Context(), nil, map[string]bool{}, inventory, start); err != nil || !slices.Equal(admitted, []string{"run-c"}) {
		t.Fatalf("admitted %v while B waited for A, error %v", admitted, err)
	}
}
