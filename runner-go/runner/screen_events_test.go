package runner

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type eventDevice struct {
	Driver
	locked atomic.Bool
	notify chan func()
}

func (d *eventDevice) ReadScreen(context.Context, protocol.Device) (*protocol.Screen, error) {
	lock := "unlocked"
	if d.locked.Load() {
		lock = "locked"
	}
	return &protocol.Screen{Lock: lock, Display: "on", ObservedAt: time.Now().UnixMilli()}, nil
}
func (d *eventDevice) WatchScreen(ctx context.Context, _ protocol.Device, fn func()) error {
	select {
	case d.notify <- fn:
	case <-ctx.Done():
		return ctx.Err()
	}
	<-ctx.Done()
	return ctx.Err()
}

type screenCloud struct {
	Cloud
	updates chan protocol.ScreenUpdate
}

func (c screenCloud) DeviceScreen(ctx context.Context, m protocol.ScreenUpdate) error {
	select {
	case c.updates <- m:
	case <-ctx.Done():
	}
	return nil
}
func TestDeviceChangePostsIndependentlyOfHeartbeat(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, phone := versionFixture()
	api := screenCloud{updates: make(chan protocol.ScreenUpdate, 5)}
	d := &eventDevice{notify: make(chan func(), 1)}
	s := Service{Cloud: api, Drivers: map[string]Driver{phone.Platform: d}, awakeStatus: &sync.Map{}}
	devices := []protocol.Device{phone}
	watches := map[string]*screenWatch{}
	s.watchScreens(ctx, watches, devices, nil)
	waitFor := func(lock string) {
		t.Helper()
		select {
		case e := <-api.updates:
			if e.Screen.Lock != lock || e.ConnectionID != phone.ConnectionID {
				t.Fatal(e)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("missing screen event", lock)
		}
	}
	waitFor("unlocked")
	fn := <-d.notify
	d.locked.Store(true)
	fn()
	fn()
	waitFor("locked")
	fn()
	select {
	case e := <-api.updates:
		t.Fatal("duplicate event", e)
	case <-time.After(350 * time.Millisecond):
	}
	s.watchScreens(ctx, watches, nil, nil)
	if len(watches) != 0 {
		t.Fatal("stale subscription")
	}
}

func TestInFlightWorkerTracksScreenAcrossReconnect(t *testing.T) {
	for _, missing := range []bool{false, true} {
		t.Run(map[bool]string{false: "port-change", true: "disconnect"}[missing], func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			_, phone := versionFixture()
			d := &eventDevice{notify: make(chan func(), 2)}
			d.locked.Store(true)
			api := screenCloud{updates: make(chan protocol.ScreenUpdate, 4)}
			service := Service{Cloud: api, Drivers: map[string]Driver{phone.Platform: d}, awakeStatus: &sync.Map{}}
			watches := map[string]*screenWatch{}
			running := map[string]bool{phone.ID: true}
			await := func(lock string) {
				t.Helper()
				select {
				case msg := <-api.updates:
					if msg.Screen.Lock != lock || msg.ConnectionID != phone.ConnectionID {
						t.Fatal(msg)
					}
				case <-time.After(2 * time.Second):
					t.Fatal("missing screen update", lock)
				}
			}
			service.watchScreens(ctx, watches, []protocol.Device{phone}, running)
			await("locked")
			// These are the exact references retained when the task started.
			snapshot, wakes := watches[phone.ID].snapshot, watches[phone.ID].changed
			<-wakes
			service.watchScreens(ctx, watches, nil, running, phone.ID)
			if snapshot().Lock != "locked" {
				t.Fatal("platform inventory error discarded the valid screen observation")
			}
			if missing {
				service.watchScreens(ctx, watches, nil, running)
				if snapshot().Lock != "unknown" {
					t.Fatal("old lock state survived disconnect")
				}
				<-wakes
			}
			phone.ConnectionID += "-new"
			d.locked.Store(false)
			service.watchScreens(ctx, watches, []protocol.Device{phone}, running)
			await("unlocked")
			if snapshot().Lock != "unlocked" {
				t.Fatal("task missed the fresh state", snapshot())
			}
			select {
			case <-wakes:
			default:
				t.Fatal("task was not woken on reconnect")
			}
			service.watchScreens(ctx, watches, nil, nil)
			if len(watches) != 0 || snapshot().Lock != "unknown" {
				t.Fatal("idle offline phone retained its subscription or state")
			}
		})
	}
}
