package runner

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type handoffSession struct {
	simulatedSession
	probe func() ([]Element, error)
}

func (s *handoffSession) Find(ctx context.Context, target protocol.Locator) ([]Element, error) {
	if target.Value == "manual" {
		return s.probe()
	}
	return s.simulatedSession.Find(ctx, target)
}
func manualJournal() Journal {
	manual := step("manual", "handoff")
	manual.WaitMs = 15 * 60_000
	return journal(step("before", "assertVisible"), manual, step("after", "assertVisible"))
}
func handoffStatus(j *Journal, state string) protocol.Handoff {
	return protocol.Handoff{RunID: j.Assignment.Job.RunID, CaseID: j.Assignment.Job.CaseID, DeviceID: j.Assignment.DeviceID, StepID: "manual", RequestID: "6fa3159b-7624-4727-bdab-20cbf1900474", State: state, ExpiresAt: j.HandoffUntil}
}

type handoffForegroundPhone struct {
	simulatedSession
	front   string
	locked  bool
	lockErr error
}

func (s *handoffForegroundPhone) Foreground(context.Context) (string, error) { return s.front, nil }
func (s *handoffForegroundPhone) IsLocked(context.Context) (bool, error)     { return s.locked, s.lockErr }

func TestHandoffReportsForegroundTransitionsAcrossRestart(t *testing.T) {
	j := manualJournal()
	phone := &handoffForegroundPhone{front: "com.other.app", simulatedSession: simulatedSession{state: map[string]string{"manual": "", "after": ""}}}
	e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
		if mode == "observe" {
			return handoffStatus(&j, "completed"), time.Now().UnixMilli(), nil
		}
		// End this poll like a broken link. Each following poll loads from disk.
		return protocol.Handoff{}, 0, &cloud.StatusError{Status: 409}
	}}
	if err := e.append(&j, "step", "before", "Step completed.", true); err != nil {
		t.Fatal(err)
	}
	outstanding := func() {
		t.Helper()
		result, err := e.Execute(context.Background(), phone, &j)
		if result != nil || !errors.Is(err, ErrDeviceDisconnected) {
			t.Fatalf("expected original handoff to stay open: %v, %v", result, err)
		}
		stored, err := e.Store.Load()
		if err != nil || len(stored) != 1 || stored[0].Checkpoint != 1 {
			t.Fatal(stored, err)
		}
		j = stored[0]
	}
	outstanding()
	outstanding()
	phone.front, phone.locked = fixtureApp, true
	outstanding()
	phone.locked, phone.lockErr = false, ErrUIUnavailable
	outstanding()
	for _, event := range j.Events {
		if event.Message == handoffReturned {
			t.Fatal("unverified return", event)
		}
	}
	phone.lockErr = nil
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || len(phone.taps) != 0 {
		t.Fatal(result, err, phone.taps)
	}
	var transitions []string
	for _, event := range j.Events {
		if event.Message == handoffLeftApp || event.Message == handoffReturned {
			transitions = append(transitions, event.Kind+"/"+event.Message)
		}
	}
	if !reflect.DeepEqual(transitions, []string{"warning/" + handoffLeftApp, "recovery/" + handoffReturned}) {
		t.Fatal(transitions)
	}
}

func TestHandoffSurvivesReadTimeoutAndLostCloudResponse(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	j := manualJournal()
	reads := 0
	phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"before": "", "after": ""}}, probe: func() ([]Element, error) {
		reads++
		switch reads {
		case 1:
			return nil, nil
		case 2:
			return nil, context.DeadlineExceeded
		case 3:
			return nil, ErrUIUnavailable
		}
		return []Element{{Visible: true}}, nil
	}}
	calls := map[string]int{}
	var deadline int64
	e := Executor{Store: store, Handoff: func(ctx context.Context, stepID, mode string) (protocol.Handoff, int64, error) {
		calls[mode]++
		if deadline == 0 {
			deadline = j.HandoffUntil
		}
		if j.Checkpoint != 1 || j.HandoffUntil != deadline {
			t.Fatalf("checkpoint/deadline changed while waiting: %+v", j)
		}
		if mode == "open" {
			if calls[mode] == 2 {
				return protocol.Handoff{}, 0, &cloud.StatusError{Operation: "handoff", Status: 503}
			}
			return handoffStatus(&j, "waiting"), time.Now().UnixMilli(), nil
		}
		if mode != "observe" {
			t.Fatalf("unexpected close: %s", mode)
		}
		if calls[mode] == 1 {
			return protocol.Handoff{}, 0, io.ErrUnexpectedEOF
		}
		return handoffStatus(&j, "completed"), time.Now().UnixMilli(), nil
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 3 || reads != 4 || calls["observe"] != 2 {
		t.Fatalf("result=%+v err=%v checkpoint=%d calls=%v", result, err, j.Checkpoint, calls)
	}
	if !reflect.DeepEqual(phone.finds, []string{"before", "after"}) || len(phone.taps) != 0 {
		t.Fatal("unexpected replay or device action")
	}
	var marks []protocol.HandoffRead
	for _, event := range j.Events {
		if event.HandoffRead != nil {
			marks = append(marks, *event.HandoffRead)
		}
	}
	if len(marks) != 1 || marks[0].Phase != "recovering" || marks[0].RequestID != handoffStatus(&j, "completed").RequestID {
		t.Fatalf("expected one durable machine recovery for both failed reads: %+v", marks)
	}
}

func TestHandoffDoesNotRetryPermanentErrorsOrCountLeaseConflictAsFailure(t *testing.T) {
	for _, status := range []int{403, 409} {
		store, _ := NewJournalStore(t.TempDir())
		j := manualJournal()
		phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"before": ""}}, probe: func() ([]Element, error) { return nil, nil }}
		e := Executor{Store: store, Handoff: func(context.Context, string, string) (protocol.Handoff, int64, error) {
			return protocol.Handoff{}, 0, &cloud.StatusError{Operation: "handoff", Status: status}
		}}
		result, err := e.Execute(context.Background(), phone, &j)
		if j.Checkpoint != 1 || j.HandoffUntil == 0 {
			t.Fatal("lost handoff checkpoint")
		}
		if status == 409 {
			if !errors.Is(err, ErrDeviceDisconnected) || result != nil {
				t.Fatalf("lease conflict finalized: %+v, %v", result, err)
			}
		} else if err != nil || result == nil || result.Verdict != "blocked" || !strings.Contains(result.Message, "403") {
			t.Fatalf("unexpected failure diagnostic: %+v, %v", result, err)
		}
	}
}

func TestHandoffActuallyExpiresAtItsOriginalDeadline(t *testing.T) {
	store, _ := NewJournalStore(t.TempDir())
	j := manualJournal()
	j.Assignment.Job.Steps[1].WaitMs = 300
	phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"before": ""}}, probe: func() ([]Element, error) { return nil, ErrUIUnavailable }}
	e := Executor{Store: store, Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
		state := "waiting"
		if mode == "expire" {
			if time.Now().UnixMilli() < j.HandoffUntil {
				t.Fatal("early expiry")
			}
			state = "expired"
		}
		return handoffStatus(&j, state), time.Now().UnixMilli(), nil
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	result, err := e.Execute(ctx, phone, &j)
	if err != nil || result == nil || result.Verdict != "blocked" || !strings.Contains(result.Message, "到期") || j.Checkpoint != 1 {
		t.Fatalf("result=%+v err=%v", result, err)
	}
}

type frozenDriver struct {
	Driver
	launches []bool
	attempt  int
}

func (d *frozenDriver) Open(ctx context.Context, device protocol.Device, app string, launch bool) (Session, error) {
	d.launches = append(d.launches, launch)
	d.attempt++
	// An initial reconnect may itself be temporarily unavailable.
	if d.attempt == 3 {
		return nil, ErrSessionLost
	}
	lost := d.attempt <= 4
	return &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"after": ""}}, probe: func() ([]Element, error) {
		if lost {
			return nil, ErrSessionLost
		}
		return []Element{{Visible: true}}, nil
	}}, nil
}

type resumedCloud struct {
	apkCloud
	j *Journal
}

func (c *resumedCloud) Handoff(_ context.Context, _ protocol.Lease, step, mode string) (protocol.Handoff, int64, error) {
	if mode != "observe" {
		return protocol.Handoff{}, 0, errors.New("unexpected new handoff")
	}
	return handoffStatus(c.j, "completed"), time.Now().UnixMilli(), nil
}
func TestRepeatedHelperLossWhileWaitingPreservesOriginalDeadlineAndCheckpoint(t *testing.T) {
	store, _ := NewJournalStore(t.TempDir())
	j := manualJournal()
	j.Checkpoint = 1
	j.Events = []protocol.Event{{Sequence: 1, Kind: "started"}, {Sequence: 2, Kind: "step", StepID: "before"}}
	j.HandoffUntil = time.Now().Add(10 * time.Minute).UnixMilli()
	j.HandoffID = handoffStatus(&j, "waiting").RequestID
	deadline, id := j.HandoffUntil, j.HandoffID
	d := &frozenDriver{}
	cloud := &resumedCloud{j: &j}
	s := Service{Store: store, Cloud: cloud, Drivers: map[string]Driver{protocol.Android: d}, AppIDs: map[string]string{protocol.Android: fixtureApp}}
	device := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, Platform: protocol.Android, ConnectionID: j.Assignment.ConnectionID, Connection: "connected"}
	for i := 0; i < 3; i++ {
		now := time.Now().UnixMilli()
		var err error
		j, err = s.runAssignment(context.Background(), j, device, protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + 30000}, true)
		if err != nil {
			t.Fatal(err)
		}
		if i < 2 && (j.Result != nil || j.Checkpoint != 1 || j.HandoffID != id || j.HandoffUntil != deadline) {
			t.Fatal("lost active request")
		}
	}
	if j.Result == nil || j.Result.Verdict != "passed" || j.Checkpoint != 3 || len(d.launches) != 5 {
		t.Fatalf("result=%+v launches=%v", j.Result, d.launches)
	}
	for _, relaunch := range d.launches {
		if relaunch {
			t.Fatal("restarted AUT while reopening helper")
		}
	}
}

func journalAtManualStep() Journal {
	j := manualJournal()
	j.Checkpoint = 1
	j.Events = []protocol.Event{{Sequence: 1, Kind: "started"}, {Sequence: 2, Kind: "step", StepID: "before"}}
	return j
}

func TestExpiredHandoffOnlyAcceptsPreviouslyCommittedProof(t *testing.T) {
	for _, state := range []string{"waiting", "expired", "completed"} {
		t.Run(state, func(t *testing.T) {
			store, _ := NewJournalStore(t.TempDir())
			j := journalAtManualStep()
			j.HandoffUntil = time.Now().Add(-time.Second).UnixMilli()
			phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"after": ""}}, probe: func() ([]Element, error) {
				t.Fatal("read physical evidence after deadline")
				return nil, nil
			}}
			e := Executor{Store: store, Handoff: func(_ context.Context, step, mode string) (protocol.Handoff, int64, error) {
				if mode != "expire" || step != "manual" {
					t.Fatalf("cloud mode = %s for %s", mode, step)
				}
				return handoffStatus(&j, state), time.Now().UnixMilli(), nil
			}}
			result, err := e.Execute(context.Background(), phone, &j)
			if err != nil || result == nil {
				t.Fatalf("result=%+v err=%v", result, err)
			}
			if state == "completed" {
				if result.Verdict != "passed" || j.Checkpoint != 3 {
					t.Fatalf("lost previously committed proof: %+v", result)
				}
			} else if result.Verdict != "blocked" || result.StepID != "manual" || j.Checkpoint != 1 {
				t.Fatalf("accepted unverified outcome: %+v", result)
			}
		})
	}
}

func TestPhoneProofReturningAcrossDeadlineIsDiscarded(t *testing.T) {
	store, _ := NewJournalStore(t.TempDir())
	j := journalAtManualStep()
	phone := &handoffSession{probe: func() ([]Element, error) {
		j.HandoffUntil = time.Now().Add(-time.Millisecond).UnixMilli()
		return []Element{{Visible: true}}, nil
	}}
	e := Executor{Store: store, Handoff: func(_ context.Context, step, mode string) (protocol.Handoff, int64, error) {
		if mode != "expire" {
			t.Fatalf("unexpected %s after late proof", mode)
		}
		return protocol.Handoff{}, 0, &cloud.StatusError{Operation: "handoff", Status: 409}
	}}
	result, err := e.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "blocked" || result.StepID != "manual" || j.Checkpoint != 1 || j.HandoffID != "" {
		t.Fatalf("unacknowledged deadline: result=%+v err=%v checkpoint=%d", result, err, j.Checkpoint)
	}
}

func TestOfflineHandoffHoldsOnlyItsOwnDeviceUntilExpiry(t *testing.T) {
	store, _ := NewJournalStore(t.TempDir())
	j := journalAtManualStep()
	j.HandoffUntil = time.Now().Add(time.Minute).UnixMilli()
	active := map[string]Journal{j.Assignment.Job.RunID: j}
	other := strings.Repeat("c", 64)
	device := protocol.Device{HardwareHash: other, ID: other, Connection: "connected", Readiness: "ready", Platform: protocol.Android}
	cloud := &testAwakeCloud{}
	s := Service{Cloud: cloud, Store: store}
	pollTestSchedule(t, s, active, map[string]protocol.Device{other: device})
	if !reflect.DeepEqual(cloud.claimed, []string{other}) || active[j.Assignment.Job.RunID].Result != nil {
		t.Fatal("another device was held or the offline request closed too soon")
	}
	j.HandoffUntil = time.Now().Add(-time.Second).UnixMilli()
	active[j.Assignment.Job.RunID] = j
	cloud.claimed = nil
	pollTestSchedule(t, s, active, map[string]protocol.Device{other: device})
	result := active[j.Assignment.Job.RunID].Result
	if !reflect.DeepEqual(cloud.claimed, []string{other}) || result == nil || result.Verdict != "needs-review" || result.StepID != "manual" {
		t.Fatalf("claimed=%v offline result=%+v", cloud.claimed, result)
	}
}

func TestHandoffCreatesDurableRequestWhenFirstObservationLosesSession(t *testing.T) {
	j := manualJournal()
	store := recoveryStore(t)
	var modes []string
	recovered := false
	phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"before": "", "after": ""}}, probe: func() ([]Element, error) {
		if !recovered {
			return nil, ErrSessionLost
		}
		return []Element{{Visible: true}}, nil
	}}
	executor := Executor{Store: store, Handoff: func(ctx context.Context, step, mode string) (protocol.Handoff, int64, error) {
		modes = append(modes, mode)
		state := "waiting"
		if mode == "observe" {
			state = "completed"
		}
		return handoffStatus(&j, state), time.Now().UnixMilli(), nil
	}}
	result, err := executor.Execute(context.Background(), phone, &j)
	if result != nil || !errors.Is(err, ErrSessionLost) || !reflect.DeepEqual(modes, []string{"open"}) {
		t.Fatalf("expected a waiting request before session recovery: result=%+v err=%v modes=%v", result, err, modes)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 || saved[0].Checkpoint != 1 || saved[0].HandoffID == "" || saved[0].HandoffUntil != j.HandoffUntil {
		t.Fatalf("initial handoff checkpoint was not persisted: %v, %v", saved, err)
	}
	j = saved[0]
	recovered = true
	result, err = executor.Execute(context.Background(), phone, &j)
	if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 3 ||
		!reflect.DeepEqual(modes, []string{"open", "observe"}) || len(phone.taps) != 0 {
		t.Fatalf("result=%+v err=%v checkpoint=%d modes=%v taps=%v", result, err, j.Checkpoint, modes, phone.taps)
	}
}

func TestTimelyHandoffObservationSurvivesDelayedDelivery(t *testing.T) {
	for _, restart := range []bool{false, true} {
		t.Run(map[bool]string{false: "retry", true: "restart"}[restart], func(t *testing.T) {
			j := journalAtManualStep()
			j.HandoffID = handoffStatus(&j, "waiting").RequestID
			j.HandoffUntil = time.Now().Add(350 * time.Millisecond).UnixMilli()
			initialDeadline := j.HandoffUntil
			store := recoveryStore(t)
			reads, sends := 0, 0
			phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"after": ""}}, probe: func() ([]Element, error) {
				reads++
				return []Element{{Visible: true}}, nil
			}}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var savedProof protocol.HandoffObservation
			e := Executor{Store: store, Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
				sends++
				if mode != "observe" || j.HandoffProof == nil || j.HandoffProof.RequestID != j.HandoffID || j.HandoffProof.ObservedAt >= initialDeadline {
					t.Fatalf("lost proof mode=%s proof=%+v", mode, j.HandoffProof)
				}
				if sends == 1 {
					savedProof = *j.HandoffProof
					if restart {
						cancel()
					}
					return protocol.Handoff{}, 0, &cloud.StatusError{Status: 503}
				}
				if *j.HandoffProof != savedProof || time.Now().UnixMilli() < initialDeadline {
					t.Fatal("proof altered or deadline not crossed")
				}
				return handoffStatus(&j, "completed"), time.Now().UnixMilli(), nil
			}}
			result, err := e.Execute(ctx, phone, &j)
			if restart {
				if result != nil || (err != nil && !errors.Is(err, context.Canceled)) {
					t.Fatal(result, err)
				}
				items, err := store.Load()
				if err != nil || len(items) != 1 || items[0].HandoffProof == nil || *items[0].HandoffProof != savedProof {
					t.Fatal(items, err)
				}
				j = items[0]
				time.Sleep(time.Until(time.UnixMilli(initialDeadline)) + time.Millisecond)
				result, err = e.Execute(context.Background(), phone, &j)
				if err != nil {
					t.Fatal(err)
				}
			}
			if err != nil || result == nil || result.Verdict != "passed" || reads != 1 || sends != 2 || j.Checkpoint != 3 || len(phone.taps) != 0 || j.HandoffProof != nil {
				t.Fatalf("result=%+v err=%v reads=%d sends=%d step=%d", result, err, reads, sends, j.Checkpoint)
			}
		})
	}
}

func TestPersistedHandoffObservationRecoversAfterBothDeadlines(t *testing.T) {
	store := recoveryStore(t)
	j := journalAtManualStep()
	now := time.Now()
	j.Assignment.LeaseExpiresAt = now.Add(-3 * time.Second).UnixMilli()
	j.HandoffUntil = now.Add(-time.Second).UnixMilli()
	j.HandoffID = handoffStatus(&j, "waiting").RequestID
	j.HandoffProof = &protocol.HandoffObservation{RequestID: j.HandoffID, ObservedAt: j.HandoffUntil - 20}
	if err := store.Save(&j); err != nil {
		t.Fatal(err)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatal(saved, err)
	}
	api := &checkpointAPI{}
	device := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.DeviceID, ConnectionID: "usb-fresh", Platform: protocol.Android, Connection: "connected"}
	api.resume = func(req protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
		if req.HandoffObservation == nil || *req.HandoffObservation != *j.HandoffProof || req.StepID != "manual" || req.VerifyAfterTap || req.LeaseToken != j.Assignment.LeaseToken {
			t.Fatal(req)
		}
		wall := time.Now().UnixMilli()
		return protocol.ResumeGrant{LeaseToken: "1c333333-bbbb-4111-8123-123456789abc", LeaseTiming: protocol.LeaseTiming{ConnectionID: device.ConnectionID, ServerTime: wall, LeaseExpiresAt: wall + 30000}}, nil
	}
	service := Service{Store: store, Cloud: api}
	active := map[string]Journal{j.Assignment.Job.RunID: saved[0]}
	if picked, _ := pollTestSchedule(t, service, active, nil); picked != nil || active[j.Assignment.Job.RunID].Result != nil {
		t.Fatal("premature terminal state", picked, active)
	}
	picked, resume := pollTestSchedule(t, service, active, map[string]protocol.Device{device.ID: device})
	if !resume || picked == nil || picked.Assignment.LeaseToken == j.Assignment.LeaseToken {
		t.Fatal(picked)
	}
	exec := Executor{Store: store, Handoff: func(_ context.Context, step, mode string) (protocol.Handoff, int64, error) {
		if step != "manual" || mode != "observe" || picked.HandoffProof == nil || *picked.HandoffProof != *j.HandoffProof {
			t.Fatal(step, mode, picked.HandoffProof)
		}
		return handoffStatus(picked, "completed"), time.Now().UnixMilli(), nil
	}}
	phone := &handoffSession{simulatedSession: simulatedSession{state: map[string]string{"after": ""}}, probe: func() ([]Element, error) { t.Fatal("replayed manual step"); return nil, nil }}
	result, err := exec.Execute(context.Background(), phone, picked)
	if err != nil || result == nil || result.Verdict != "passed" || !reflect.DeepEqual(phone.finds, []string{"after"}) || len(phone.taps) != 0 {
		t.Fatal(result, err, phone.finds, phone.taps)
	}
}
