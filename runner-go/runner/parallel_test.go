package runner

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// The cloud offers two cases for the same Android and a separate iPhone case.
// It assigns exactly what the Runner advertises, without a second device lock.
type parallelTestCloud struct {
	drainTestCloud
	queue   []protocol.Assignment
	reports chan string
}

func (c *parallelTestCloud) Claim(_ context.Context, req protocol.Claim) (protocol.ClaimReply, error) {
	for i, a := range c.queue {
		if slices.Contains(req.HardwareHashes, a.HardwareHash) {
			c.queue = slices.Delete(c.queue, i, i+1)
			now := time.Now().UnixMilli()
			a.LeaseExpiresAt = now + 30_000
			return protocol.ClaimReply{Assignment: &a, ServerTime: now}, nil
		}
	}
	return protocol.ClaimReply{}, nil
}

func (*parallelTestCloud) Renew(context.Context, protocol.Lease) (protocol.LeaseTiming, error) {
	now := time.Now().UnixMilli()
	return protocol.LeaseTiming{ServerTime: now, LeaseExpiresAt: now + 30_000}, nil
}

func (c *parallelTestCloud) Result(_ context.Context, l protocol.Lease, r protocol.Result) error {
	c.reports <- l.RunID + "/" + r.Verdict
	return nil
}

func TestRunnerSchedulesIndependentPhonesDuringHandoff(t *testing.T) {
	waitStep := step("account", "handoff")
	waitStep.Prompt, waitStep.WaitMs = "Confirm the account on this phone", 30_000
	first := journal(waitStep).Assignment
	second := journal(step("account", "assertVisible")).Assignment
	second.Job.RunID = "same-android-next"
	other := journal(step("home", "assertVisible")).Assignment
	other.Job.RunID, other.Job.Platform = "iphone-independent", protocol.IOS
	other.HardwareHash, other.ConnectionID = strings.Repeat("b", 64), "ios-usb"
	other.DeviceID = other.HardwareHash
	phone := &simulatedSession{state: map[string]string{}}
	device := func(a protocol.Assignment) protocol.Device {
		return protocol.Device{ID: a.DeviceID, HardwareHash: a.HardwareHash, ConnectionID: a.ConnectionID, Connection: "connected", Readiness: "ready"}
	}
	c := &parallelTestCloud{
		drainTestCloud: drainTestCloud{assignment: first, session: phone, handoff: make(chan struct{}), humanDone: make(chan struct{})},
		queue:          []protocol.Assignment{first, second, other}, reports: make(chan string, 8),
	}
	store := recoveryStore(t)
	s := Service{Store: store, Cloud: c, AppIDs: map[string]string{protocol.Android: fixtureApp, protocol.IOS: fixtureApp},
		Drivers: map[string]Driver{
			protocol.Android: drainTestDriver{device(first), phone},
			protocol.IOS:     drainTestDriver{device(other), &simulatedSession{state: map[string]string{"home": "Home"}}},
		}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := awaitDrainTest(t, done); err != nil {
			t.Errorf("Runner stopped with %v", err)
		}
	})
	awaitDrainTest(t, c.handoff)
	if got := awaitDrainTest(t, c.reports); got != other.Job.RunID+"/passed" {
		t.Fatalf("while Android was waiting for a human, got %s", got)
	}
	close(c.humanDone)
	for _, want := range []string{first.Job.RunID, second.Job.RunID} {
		if got := awaitDrainTest(t, c.reports); got != want+"/passed" {
			t.Fatalf("Android result %s, want %s/passed", got, want)
		}
	}
}
