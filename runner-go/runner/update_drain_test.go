package runner

import (
	"context"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type drainTestCloud struct {
	apkCloud
	assignment protocol.Assignment
	session    *simulatedSession
	claims     chan chan protocol.ClaimReply
	handoff    chan struct{}
	humanDone  chan struct{}
	results    chan protocol.Result
	reportDone chan struct{}
}

func (c *drainTestCloud) Heartbeat(context.Context, protocol.Heartbeat) (protocol.HeartbeatReply, error) {
	return protocol.HeartbeatReply{}, nil
}

func (c *drainTestCloud) Claim(ctx context.Context, _ protocol.Claim) (protocol.ClaimReply, error) {
	reply := make(chan protocol.ClaimReply, 1)
	select {
	case c.claims <- reply:
	case <-ctx.Done():
		return protocol.ClaimReply{}, ctx.Err()
	}
	select {
	case assignment := <-reply:
		return assignment, nil
	case <-ctx.Done():
		return protocol.ClaimReply{}, ctx.Err()
	}
}

func (c *drainTestCloud) Reconnect(context.Context, protocol.Lease, string) (protocol.LeaseTiming, error) {
	now := time.Now().UnixMilli()
	return protocol.LeaseTiming{ConnectionID: c.assignment.ConnectionID, LeaseExpiresAt: now + 30_000, ServerTime: now}, nil
}

func (c *drainTestCloud) Handoff(ctx context.Context, _ protocol.Lease, stepID, mode string) (protocol.Handoff, int64, error) {
	if mode == "open" {
		close(c.handoff)
		select {
		case <-ctx.Done():
			return protocol.Handoff{}, 0, ctx.Err()
		case <-c.humanDone:
			c.session.state["account"] = "Account"
		}
	}
	now := time.Now().UnixMilli()
	return protocol.Handoff{RequestID: "6fa3159b-7624-4727-bdab-20cbf1900474", RunID: c.assignment.Job.RunID,
		CaseID: c.assignment.Job.CaseID, DeviceID: c.assignment.DeviceID, StepID: stepID, State: "completed", ExpiresAt: now + 30_000}, now, nil
}

func (c *drainTestCloud) Result(ctx context.Context, _ protocol.Lease, result protocol.Result) error {
	select {
	case c.results <- result:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-c.reportDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type drainTestDriver struct {
	device  protocol.Device
	session *simulatedSession
}

func (d drainTestDriver) Discover(context.Context) ([]protocol.Device, error) {
	return []protocol.Device{d.device}, nil
}

func (d drainTestDriver) Open(context.Context, protocol.Device, string, bool) (Session, error) {
	return d.session, nil
}

func awaitDrainTest[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Runner")
		var zero T
		return zero
	}
}

func TestUpdateDrainFinishesAssignedHandoffAndReportsBeforeStopping(t *testing.T) {
	for _, origin := range []string{"claim in flight", "inherited journal"} {
		t.Run(origin, func(t *testing.T) {
			handoff := step("account", "handoff")
			handoff.Prompt, handoff.WaitMs = "Confirm on phone", 30_000
			j := journal(handoff)
			now := time.Now().UnixMilli()
			j.Assignment.LeaseExpiresAt = now + 30_000
			store, err := NewJournalStore(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			drain := NewUpdateDrain()
			var ready <-chan struct{}
			var release func()
			reserve := func() {
				t.Helper()
				var ok bool
				if ready, release, ok = drain.Reserve(); !ok {
					t.Fatal("could not reserve worker")
				}
				t.Cleanup(release)
			}
			if origin == "inherited journal" {
				if err := store.Save(&j); err != nil {
					t.Fatal(err)
				}
				reserve()
			}
			device := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash,
				ConnectionID: j.Assignment.ConnectionID, Connection: "connected", Readiness: "ready"}
			c := &drainTestCloud{assignment: j.Assignment, session: &simulatedSession{state: map[string]string{}},
				claims: make(chan chan protocol.ClaimReply, 1), handoff: make(chan struct{}), humanDone: make(chan struct{}),
				results: make(chan protocol.Result, 1), reportDone: make(chan struct{})}
			s := Service{Cloud: c, Store: store, UpdateDrain: drain, Drivers: map[string]Driver{protocol.Android: drainTestDriver{device, c.session}},
				AppIDs: map[string]string{protocol.Android: fixtureApp}}
			ctx, cancel := context.WithCancel(context.Background())
			stopped := make(chan error, 1)
			go func() { stopped <- s.Run(ctx) }()
			t.Cleanup(func() {
				cancel()
				if err := awaitDrainTest(t, stopped); err != nil {
					t.Errorf("Runner stopped with %v", err)
				}
			})
			if origin == "claim in flight" {
				reply := awaitDrainTest(t, c.claims)
				reserve()
				reply <- protocol.ClaimReply{Assignment: &j.Assignment, ServerTime: now}
			}
			awaitDrainTest(t, c.handoff)
			select {
			case <-ready:
				t.Fatal("acknowledged idle while waiting for a human")
			default:
			}
			close(c.humanDone)
			if result := awaitDrainTest(t, c.results); result.Verdict != "passed" {
				t.Fatalf("handoff result = %+v", result)
			}
			select {
			case <-ready:
				t.Fatal("acknowledged idle before the cloud accepted the result")
			default:
			}
			close(c.reportDone)
			awaitDrainTest(t, ready)
			if held, err := store.Load(); err != nil || len(held) != 0 {
				t.Fatalf("idle with pending journals %v, %v", held, err)
			}
			select {
			case <-c.claims:
				t.Fatal("claimed fresh work before reservation released")
			default:
			}
			release()
			awaitDrainTest(t, c.claims)
		})
	}
}
