package runner

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type lostClaimCloud struct {
	drainTestCloud
	phase   int
	cancel  context.CancelFunc
	key     string
	offers  []string
	accepts int
	final   protocol.Result
}

func (*lostClaimCloud) Heartbeat(context.Context, protocol.Heartbeat) (protocol.HeartbeatReply, error) {
	return protocol.HeartbeatReply{SupportsClaimReceipts: true}, nil
}

func (c *lostClaimCloud) Claim(_ context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	key := req.ClaimRequests[c.assignment.HardwareHash]
	if key == "" {
		return protocol.ClaimReply{}, nil
	}
	c.offers = append(c.offers, key)
	a := c.assignment
	a.ClaimRequestID = key
	now := time.Now().UnixMilli()
	a.LeaseExpiresAt = now + 30_000
	if c.phase == 1 {
		c.key = key
		c.cancel()
		return protocol.ClaimReply{}, errors.New("initial response lost")
	}
	if key != c.key {
		return protocol.ClaimReply{}, nil
	}
	return protocol.ClaimReply{Assignment: &a, ServerTime: now}, nil
}

func (c *lostClaimCloud) AcceptClaim(_ context.Context, l protocol.Lease, hardware, connection string) (protocol.ResumeGrant, error) {
	c.accepts++
	if c.phase == 2 {
		c.cancel()
		return protocol.ResumeGrant{}, errors.New("acceptance response lost")
	}
	now := time.Now().UnixMilli()
	return protocol.ResumeGrant{LeaseToken: "5c15308d-ae9b-4905-8f0a-79cc0be31bd6",
		LeaseTiming: protocol.LeaseTiming{ConnectionID: connection, ServerTime: now, LeaseExpiresAt: now + 30_000}}, nil
}

func (c *lostClaimCloud) Result(_ context.Context, _ protocol.Lease, result protocol.Result) error {
	c.final = result
	c.cancel()
	return nil
}

func TestFirstClaimAndAcceptanceLostAcrossTwoRunnerRestarts(t *testing.T) {
	assignment := journal(step("submit", "tap"), step("receipt", "assertVisible")).Assignment
	assignment.Job.Steps[0].After = &assignment.Job.Steps[1].Target
	phone := &simulatedSession{state: map[string]string{"submit": "Submit"}}
	phone.tap = func(context.Context, string) error { phone.state["receipt"] = "Saved"; return nil }
	device := protocol.Device{ID: assignment.DeviceID, HardwareHash: assignment.HardwareHash, ConnectionID: assignment.ConnectionID,
		Connection: "connected", Readiness: "ready"}
	dir := t.TempDir()
	api := &lostClaimCloud{drainTestCloud: drainTestCloud{assignment: assignment}}
	for phase := 1; phase <= 3; phase++ {
		store, err := NewJournalStore(dir)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 7*time.Second)
		api.phase, api.cancel = phase, cancel
		s := Service{Cloud: api, Store: store, Drivers: map[string]Driver{protocol.Android: drainTestDriver{device, phone}},
			AppIDs: map[string]string{protocol.Android: fixtureApp}}
		err = s.Run(ctx)
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		if phase < 3 && len(phone.taps) != 0 {
			t.Fatalf("phase %d touched phone before obtaining a lease", phase)
		}
		js, err := store.Load()
		if err != nil {
			t.Fatal(err)
		}
		if phase == 1 && len(js) != 0 {
			t.Fatal("lost first response had a journal")
		}
		if phase == 2 && (len(js) != 1 || js[0].Assignment.ClaimRequestID != api.key) {
			t.Fatalf("offer not durable: %+v", js)
		}
	}
	if len(api.offers) != 2 || api.offers[0] == "" || api.offers[0] != api.offers[1] || api.accepts != 2 ||
		api.final.Verdict != "passed" || !slices.Equal(phone.taps, []string{"submit"}) {
		t.Fatalf("offers=%v accepts=%d result=%v taps=%v", api.offers, api.accepts, api.final, phone.taps)
	}
}
