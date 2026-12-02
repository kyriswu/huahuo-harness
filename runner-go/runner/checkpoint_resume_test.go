package runner

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type checkpointAPI struct {
	apkCloud
	resume   func(protocol.ResumeCheckpoint) (protocol.ResumeGrant, error)
	receipts []protocol.Event
	claim    protocol.Claim
	claims   int
}

func (a *checkpointAPI) Event(_ context.Context, _ protocol.Lease, e protocol.Event) error {
	a.receipts = append(a.receipts, e)
	return nil
}

func (*checkpointAPI) Reconnect(context.Context, protocol.Lease, string) (protocol.LeaseTiming, error) {
	return protocol.LeaseTiming{}, &cloud.StatusError{Operation: "reconnect", Status: 409}
}
func (a *checkpointAPI) ResumeCheckpoint(_ context.Context, req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
	return a.resume(req)
}
func (a *checkpointAPI) Claim(_ context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	a.claims++
	a.claim = req
	return protocol.ClaimReply{}, nil
}

func pollTestSchedule(t *testing.T, s Service, pending map[string]Journal, devices map[string]protocol.Device) (*Journal, bool) {
	t.Helper()
	var picked *Journal
	var resumed bool
	var stillPending *Journal
	err := s.schedule(context.Background(), pending, make(map[string]bool), devices, func(j Journal, _ protocol.LeaseTiming, device protocol.Device, resume bool) error {
		if resume {
			_, granted, err := s.recoverAssignment(context.Background(), &j, device)
			if err != nil {
				return err
			}
			if !granted {
				stillPending = &j
				return nil
			}
		}
		if picked != nil {
			t.Fatal("unexpected second assignment", j.Assignment.Job.RunID)
		}
		picked, resumed = &j, resume
		return nil
	})
	if stillPending != nil {
		pending[stillPending.Assignment.Job.RunID] = *stillPending
	}
	if err != nil {
		t.Fatal(err)
	}
	return picked, resumed
}

func TestReadCheckpointRotatesOnceAcrossLostResponseAndRestart(t *testing.T) {
	j := journal(step("open", "tap"), step("inspect", "assertVisible"))
	j.Checkpoint = 1
	j.Events = []protocol.Event{{Sequence: 1, Kind: "started", Message: "Started"}, {Sequence: 2, Kind: "step", StepID: "open", Message: "Done"}}
	j.Assignment.LeaseExpiresAt = time.Now().Add(-time.Second).UnixMilli()
	d := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, ConnectionID: "new-wireless-route", Platform: protocol.Android, Connection: "connected", Readiness: "ready"}
	store := recoveryStore(t)
	a := &checkpointAPI{}
	s := Service{Store: store, Cloud: a}
	if err := s.pauseCheckpoint(&j, "disconnected"); err != nil {
		t.Fatal(err)
	}
	active := map[string]Journal{j.Assignment.Job.RunID: j}
	inventory := map[string]protocol.Device{d.ID: d}
	calls := 0
	var nonce string
	const rotated = "1c333333-bbbb-4111-8123-123456789abc"
	a.resume = func(req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
		calls++
		saved, err := store.Load()
		if err != nil || len(saved) != 1 || saved[0].ResumeID != req.ResumeID || !leaseToken.MatchString(req.ResumeID) ||
			req.Lease != j.Assignment.Lease() || req.HardwareHash != d.HardwareHash || req.Checkpoint != 1 || req.StepID != "inspect" {
			t.Fatal(req, saved, err)
		}
		if !reflect.DeepEqual(a.receipts, []protocol.Event{j.Events[1]}) {
			t.Fatal("missing or replayed durable completion receipt", a.receipts)
		}
		if calls == 1 {
			nonce = req.ResumeID
			return protocol.ResumeGrant{}, errors.New("lost rotated grant")
		}
		if req.ResumeID != nonce {
			t.Fatal("issued a different rotation after restart")
		}
		now := time.Now().UnixMilli()
		return protocol.ResumeGrant{LeaseTiming: protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + 30_000, ConnectionID: d.ConnectionID}, LeaseToken: rotated}, nil
	}
	if pick, _ := pollTestSchedule(t, s, active, inventory); pick != nil || active[j.Assignment.Job.RunID].Result != nil {
		t.Fatal("ran or closed on lost response")
	}
	persisted, _ := store.Load()
	active = map[string]Journal{j.Assignment.Job.RunID: persisted[0]}
	pick, isResume := pollTestSchedule(t, s, active, inventory)
	saved, _ := store.Load()
	if !isResume || pick == nil || pick.Checkpoint != 1 || pick.PausedFor != "" || pick.ResumeID != "" || !reflect.DeepEqual(saved[0], *pick) ||
		pick.Assignment.LeaseToken != rotated || pick.Assignment.ConnectionID != d.ConnectionID || len(pick.Events) != 4 {
		t.Fatal(pick, saved)
	}
	phone := &simulatedSession{state: map[string]string{"inspect": "visible"}}
	result, err := (Executor{Store: store}).Execute(context.Background(), phone, pick)
	// The old Runner completed a tap without a postcondition. A successful
	// read after reconnect does not turn that receipt into business evidence.
	if err != nil || result == nil || result.Verdict != "blocked" || result.StepID != "open" ||
		len(phone.taps) != 0 || !reflect.DeepEqual(phone.finds, []string{"inspect"}) {
		t.Fatal(result, err, phone)
	}
}

func TestUncertainOperationAndExpiredUnsupportedServerFailClosed(t *testing.T) {
	for _, reason := range []string{"pending-action", "pending-navigation", "clear-incomplete", "handoff", "legacy", "wrong-token", "busy"} {
		t.Run(reason, func(t *testing.T) {
			j := journal(step("inspect", "assertVisible"))
			j.Assignment.LeaseExpiresAt = time.Now().Add(-time.Second).UnixMilli()
			d := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, ConnectionID: "wifi", Platform: protocol.Android, Connection: "connected"}
			switch reason {
			case "pending-action":
				j.Assignment.Job.Steps[0].Action = "tap"
				j.PendingStep = "inspect"
			case "pending-navigation":
				j.VisualRecovery = VisualRecovery{Pending: true, Round: 1, Navigation: []string{"返回"}}
			case "clear-incomplete":
				j.Assignment.Job.VersionConfig = &protocol.Build{InstallMode: "android_oss"}
			case "handoff":
				j.Assignment.Job.Steps[0].Action = "handoff"
			}
			calls := 0
			api := &checkpointAPI{resume: func(req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
				calls++
				switch reason {
				case "legacy":
					return protocol.ResumeGrant{}, &cloud.StatusError{Status: 404}
				case "busy":
					return protocol.ResumeGrant{}, &cloud.StatusError{Status: 425}
				case "wrong-token":
					now := time.Now().UnixMilli()
					return protocol.ResumeGrant{LeaseTiming: protocol.LeaseTiming{ConnectionID: "wifi", ServerTime: now, LeaseExpiresAt: now + 30000}, LeaseToken: req.LeaseToken}, nil
				}
				t.Fatal("requested a fresh lease for an uncertain action")
				return protocol.ResumeGrant{}, nil
			}}
			s := Service{Cloud: api, Store: recoveryStore(t)}
			active := map[string]Journal{j.Assignment.Job.RunID: j}
			if pick, _ := pollTestSchedule(t, s, active, map[string]protocol.Device{d.ID: d}); pick != nil {
				t.Fatal("executed without a valid grant", pick)
			}
			expectedReview := reason != "wrong-token" && reason != "busy"
			if saved := active[j.Assignment.Job.RunID]; (saved.Result != nil) != expectedReview || (saved.Result != nil && saved.Result.Verdict != "needs-review") {
				t.Fatal(reason, calls, saved)
			}
		})
	}
}

func TestPausedReadCheckpointFencesOnlyItsOwnPhone(t *testing.T) {
	j := journal(step("inspect", "assertVisible"))
	hashB := strings.Repeat("b", 64)
	d := protocol.Device{ID: hashB, HardwareHash: hashB, Connection: "connected", Readiness: "ready", Platform: protocol.IOS}
	a := &checkpointAPI{}
	s := Service{Cloud: a, Store: recoveryStore(t)}
	active := map[string]Journal{j.Assignment.Job.RunID: j}
	pollTestSchedule(t, s, active, map[string]protocol.Device{d.ID: d})
	paused := active[j.Assignment.Job.RunID]
	if paused.PausedFor != "disconnected" || len(paused.Events) != 1 || !reflect.DeepEqual(a.claim.HardwareHashes, []string{hashB}) {
		t.Fatal(paused, a.claim)
	}
	d.ID, d.HardwareHash, d.Platform, d.ConnectionID = j.Assignment.DeviceID, j.Assignment.HardwareHash, protocol.Android, "wifi"
	d.Screen = &protocol.Screen{Lock: "locked", ObservedAt: time.Now().UnixMilli()}
	pollTestSchedule(t, s, active, map[string]protocol.Device{d.ID: d})
	pollTestSchedule(t, s, active, map[string]protocol.Device{d.ID: d})
	paused = active[j.Assignment.Job.RunID]
	if paused.PausedFor != "locked" || len(paused.Events) != 2 || a.claims != 1 || paused.Checkpoint != 0 {
		t.Fatal(paused, a.claim)
	}
}

type settledCheckpointCloud struct {
	testAwakeCloud
	query      func(protocol.ResumeCheckpoint) (protocol.ResumeGrant, error)
	oldReports int
}

func (c *settledCheckpointCloud) ResumeCheckpoint(_ context.Context, req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
	return c.query(req)
}

func (c *settledCheckpointCloud) Result(context.Context, protocol.Lease, protocol.Result) error {
	c.oldReports++
	return &cloud.StatusError{Operation: "result", Status: 409}
}

func TestLostCheckpointSettlementSurvivesRestartAndRestoresOnlyOriginalPhone(t *testing.T) {
	for _, acknowledgment := range []bool{false, true} {
		j := journal(step("read", "assertVisible"))
		j.ResumeID = "b9260fc3-993c-4c51-b589-ecc560c15e01"
		j.PausedFor = "disconnected"
		j.Assignment.LeaseExpiresAt = time.Now().Add(-31 * time.Second).UnixMilli()
		j.Awake = &ScreenAwakeReceipt{Change: ScreenAwakeChange{UserID: "0", Applied: awakeAppliedMS}}
		id, hash := j.Assignment.Job.RunID, j.Assignment.HardwareHash
		var ack []string
		if acknowledgment {
			ack = []string{id}
		} else {
			j.Result = &protocol.Result{Verdict: "needs-review", Message: "Lease expired"}
		}
		queries := 0
		granted := false
		api := &settledCheckpointCloud{query: func(req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
			queries++
			if !req.SettlementOnly || req.ResumeID != j.ResumeID || req.Lease != j.Assignment.Lease() || req.HardwareHash != hash || req.StepID != "read" {
				t.Fatal("settlement attempted to execute or addressed another checkpoint", req)
			}
			if !granted {
				return protocol.ResumeGrant{}, &cloud.StatusError{Status: 409}
			}
			return protocol.ResumeGrant{Settled: true}, nil
		}}
		driver := &testAwakeDriver{}
		s := Service{Cloud: api, Store: recoveryStore(t), Drivers: map[string]Driver{protocol.Android: driver}}
		if err := s.Store.Save(&j); err != nil {
			t.Fatal(err)
		}
		active := map[string]Journal{id: j}
		report := func() error { return s.reportFinished(t.Context(), active, map[string]int{}, map[string]bool{}, ack) }
		_ = report()
		if len(active) != 1 || active[id].CheckpointSettled {
			t.Fatal("discarded an unresolved run")
		}
		granted = true
		if err := report(); err != nil || !active[id].CheckpointSettled || active[id].Awake == nil || !canDrain(nil, active, nil) {
			t.Fatal("failed to persist cloud settlement", active[id], err)
		}
		saved, err := s.Store.Load()
		if err != nil || len(saved) != 1 || !saved[0].CheckpointSettled {
			t.Fatal(saved, err)
		}
		active[id] = saved[0]
		ack = nil
		reports := api.oldReports
		if err := report(); err != nil || api.oldReports != reports || queries != 2 {
			t.Fatal("resubmitted settled receipt", err, queries)
		}
		device := protocol.Device{ID: hash, HardwareHash: hash, Platform: protocol.Android, ConnectionID: "after-reconnect", Connection: "connected"}
		devices := map[string]protocol.Device{hash: device}
		if err := s.restoreFinishedAwake(t.Context(), active, devices, nil); err != nil || driver.writes != 0 {
			t.Fatal(err, driver.writes)
		}
		api.allow = true
		if err := s.restoreFinishedAwake(t.Context(), active, devices, nil); err != nil || driver.writes != 1 || driver.restoredFrom != device.ConnectionID {
			t.Fatal(err, driver.writes)
		}
		if err := report(); err != nil || len(occupiedHardware(active, nil)) != 0 || queries != 2 {
			t.Fatal(err, active, queries)
		}
		saved, err = s.Store.Load()
		if err != nil || len(saved) != 0 {
			t.Fatal("settled journal remained on disk", saved, err)
		}
	}
}

func TestExpiredTapResumesOnlyItsOriginalPostcondition(t *testing.T) {
	for _, visible := range []bool{true, false} {
		t.Run(fmt.Sprintf("receipt-visible-%t", visible), func(t *testing.T) {
			save, next := step("save", "tap"), step("next", "assertVisible")
			save.After = &protocol.Locator{Using: "id", Value: "saved"}
			j := journal(save, next)
			store := recoveryStore(t)
			e := Executor{Store: store}
			phone := &simulatedSession{state: map[string]string{"save": "保存", "next": "下一步"}}
			phone.tap = func(context.Context, string) error {
				if visible {
					phone.state["saved"] = "已保存"
				}
				return ErrDeviceDisconnected
			}
			result, err := e.Execute(t.Context(), phone, &j)
			if result != nil || !errors.Is(err, ErrDeviceDisconnected) || !j.PendingTapProof || j.Checkpoint != 0 {
				t.Fatal(result, err, j)
			}
			j.Assignment.LeaseExpiresAt = time.Now().Add(-time.Second).UnixMilli()
			d := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, Platform: protocol.Android, Connection: "connected", ConnectionID: "new-wifi-route"}
			api := &checkpointAPI{resume: func(req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
				if !req.VerifyAfterTap || req.Checkpoint != 0 || req.StepID != save.ID || req.HardwareHash != d.ID {
					t.Fatal("unexpected restore request", req)
				}
				now := time.Now().UnixMilli()
				return protocol.ResumeGrant{LeaseTiming: protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + 30000, ConnectionID: d.ConnectionID}, LeaseToken: "1c333333-bbbb-4111-8123-123456789abc"}, nil
			}}
			s := Service{Store: store, Cloud: api}
			_, granted, err := s.recoverAssignment(t.Context(), &j, d)
			if err != nil || !granted || j.Result != nil {
				t.Fatal(granted, err, j.Result)
			}
			persisted, err := store.Load()
			if err != nil || len(persisted) != 1 || !pendingTapReceipt(&persisted[0]) {
				t.Fatal(persisted, err)
			}
			result, err = e.Execute(t.Context(), phone, &persisted[0])
			if err != nil || result == nil || !reflect.DeepEqual(phone.taps, []string{"save"}) {
				t.Fatal(result, err, phone.taps)
			}
			if visible && (result.Verdict != "passed" || persisted[0].Checkpoint != 2) || !visible && (result.Verdict != "needs-review" || persisted[0].Checkpoint != 0) {
				t.Fatal(result, persisted[0].Checkpoint)
			}
		})
	}
}
