package runner

import (
	"context"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

// Models the same unbound run being offered on phone B after phone A's unanswered
// offer expired. This test uses the real scheduler, journal, and device executor.
type reassignmentCloud struct {
	parallelTestCloud
	newOffer                            protocol.Assignment
	offerB                              atomic.Bool
	acceptedB                           atomic.Int32
	oldStarted, oldRelease, oldReturned chan struct{}
	newOffered, newReporting, finishNew chan struct{}
	oldOnce, offerOnce, reportOnce      sync.Once
	rounds                              chan struct{}
	verdict                             string
}

func (c *reassignmentCloud) Heartbeat(context.Context, protocol.Heartbeat) (protocol.HeartbeatReply, error) {
	select {
	case c.rounds <- struct{}{}:
	default:
	}
	return protocol.HeartbeatReply{SupportsClaimReceipts: true}, nil
}

func (c *reassignmentCloud) Claim(_ context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	a := c.newOffer
	if !c.offerB.Load() || c.acceptedB.Load() > 0 || !slices.Contains(req.HardwareHashes, a.HardwareHash) {
		return protocol.ClaimReply{}, nil
	}
	a.ClaimRequestID = req.ClaimRequests[a.HardwareHash]
	now := time.Now().UnixMilli()
	a.LeaseExpiresAt = now + 30000
	c.offerOnce.Do(func() { close(c.newOffered) })
	return protocol.ClaimReply{Assignment: &a, ServerTime: now}, nil
}

func (c *reassignmentCloud) AcceptClaim(ctx context.Context, _ protocol.Lease, hardware, connection string) (protocol.ResumeGrant, error) {
	if hardware != c.newOffer.HardwareHash {
		c.oldOnce.Do(func() { close(c.oldStarted) })
		select {
		case <-c.oldRelease:
		case <-ctx.Done():
			return protocol.ResumeGrant{}, ctx.Err()
		}
		select {
		case <-c.oldReturned:
		default:
			close(c.oldReturned)
		}
		return protocol.ResumeGrant{}, &cloud.StatusError{Operation: "accept-claim", Status: 409}
	}
	c.acceptedB.Add(1)
	now := time.Now().UnixMilli()
	return protocol.ResumeGrant{LeaseToken: "03ab6184-631c-4b92-a7c9-f6059f135245", LeaseTiming: protocol.LeaseTiming{ConnectionID: connection, ServerTime: now, LeaseExpiresAt: now + 30000}}, nil
}

func (c *reassignmentCloud) Result(ctx context.Context, _ protocol.Lease, r protocol.Result) error {
	c.verdict = r.Verdict
	c.reportOnce.Do(func() { close(c.newReporting) })
	select {
	case <-c.finishNew:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type reassignmentDriver struct {
	Driver
	devices  []protocol.Device
	sessions map[string]*simulatedSession
}

func (d reassignmentDriver) Discover(context.Context) ([]protocol.Device, error) {
	return slices.Clone(d.devices), nil
}
func (d reassignmentDriver) Open(_ context.Context, p protocol.Device, _ string, _ bool) (Session, error) {
	return d.sessions[p.HardwareHash], nil
}

func TestReassignedRunPreservesReplacementJournalAcrossOldOfferConflict(t *testing.T) {
	for _, oldInFlight := range []bool{false, true} {
		name := "old offer still on disk"
		if oldInFlight {
			name = "old acceptance still in flight"
		}
		t.Run(name, func(t *testing.T) {
			old := journal(step("submit", "tap"), step("receipt", "assertVisible"))
			old.Assignment.Job.DeviceID = ""
			old.Assignment.Job.Steps[0].After = &old.Assignment.Job.Steps[1].Target
			old.Assignment.ClaimRequestID = "a783b077-7fee-4207-843a-b45992817f82"
			old.Assignment.LeaseExpiresAt = time.Now().Add(-6 * time.Minute).UnixMilli()
			next := old.Assignment
			next.HardwareHash = strings.Repeat("b", 64)
			next.DeviceID = next.HardwareHash
			next.ConnectionID = "usb-b"
			next.LeaseToken = "13b7eb07-ba12-46e9-a7ac-e2232febd45a"
			store := recoveryStore(t)
			if err := store.Save(&old); err != nil {
				t.Fatal(err)
			}
			c := &reassignmentCloud{newOffer: next, rounds: make(chan struct{}, 1),
				oldStarted: make(chan struct{}), oldRelease: make(chan struct{}), oldReturned: make(chan struct{}),
				newOffered: make(chan struct{}), newReporting: make(chan struct{}), finishNew: make(chan struct{})}
			c.offerB.Store(!oldInFlight)
			d := reassignmentDriver{sessions: map[string]*simulatedSession{}}
			for _, a := range []protocol.Assignment{old.Assignment, next} {
				d.devices = append(d.devices, protocol.Device{ID: a.HardwareHash, HardwareHash: a.HardwareHash, ConnectionID: a.ConnectionID, Connection: "connected", Readiness: "ready"})
				phone := &simulatedSession{state: map[string]string{"submit": "Submit"}}
				phone.tap = func(context.Context, string) error { phone.state["receipt"] = "Saved"; return nil }
				d.sessions[a.HardwareHash] = phone
			}
			wake := NewUpdateDrain()
			s := Service{Cloud: c, Store: store, UpdateDrain: wake, Drivers: map[string]Driver{protocol.Android: d}, AppIDs: map[string]string{protocol.Android: fixtureApp}}
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan error, 1)
			go func() { done <- s.Run(ctx) }()
			defer func() {
				cancel()
				if err := awaitDrainTest(t, done); err != nil {
					t.Error(err)
				}
			}()
			if oldInFlight {
				awaitDrainTest(t, c.oldStarted)
				c.offerB.Store(true)
				wake.notify()
			}
			awaitDrainTest(t, c.newOffered)
			// If B was started prematurely, hold its result on the wire through the old 409.
			// A scheduler that serializes generations will start B immediately after this barrier.
			select {
			case <-c.newReporting:
			case <-time.After(100 * time.Millisecond):
			}
			close(c.oldRelease)
			if oldInFlight {
				awaitDrainTest(t, c.oldReturned)
			}
			wake.notify()
			awaitDrainTest(t, c.newReporting)
			for i := 0; i < 4; i++ {
				wake.notify()
				awaitDrainTest(t, c.rounds)
			}
			js, err := store.Load()
			if err != nil || len(js) != 1 || js[0].Assignment.HardwareHash != next.HardwareHash || js[0].Assignment.LeaseToken != "03ab6184-631c-4b92-a7c9-f6059f135245" || js[0].Checkpoint != 2 {
				t.Fatalf("late conflict removed or replaced B's journal during delivery: %+v (%v)", js, err)
			}
			close(c.finishNew)
			if c.verdict != "passed" || c.acceptedB.Load() != 1 || len(d.sessions[old.Assignment.HardwareHash].taps) != 0 || !slices.Equal(d.sessions[next.HardwareHash].taps, []string{"submit"}) {
				t.Fatalf("verdict=%s grants=%d taps on A=%v B=%v", c.verdict, c.acceptedB.Load(), d.sessions[old.Assignment.HardwareHash].taps, d.sessions[next.HardwareHash].taps)
			}
		})
	}
}
