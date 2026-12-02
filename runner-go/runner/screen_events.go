package runner

import (
	"context"
	"slices"
	"sync"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// The local subscription is a hint. Only an independent device read is published.
type screenDriver interface {
	ReadScreen(context.Context, protocol.Device) (*protocol.Screen, error)
	WatchScreen(context.Context, protocol.Device, func()) error
}

type screenPublisher interface {
	DeviceScreen(context.Context, protocol.ScreenUpdate) error
}

type screenWatch struct {
	device  protocol.Device
	cancel  context.CancelFunc
	mu      sync.Mutex
	latest  *protocol.Screen
	changed chan struct{}
}

func (w *screenWatch) snapshot() *protocol.Screen {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.latest == nil {
		return &protocol.Screen{Display: "unknown", Lock: "unknown", KeepAwake: "unavailable"}
	}
	s := *w.latest
	return &s
}

func sameFlag(a, b *bool) bool { return a == b || (a != nil && b != nil && *a == *b) }

func samePhoneScreen(a, b *protocol.Screen) bool {
	return a != nil && b != nil && a.Display == b.Display && a.Lock == b.Lock &&
		sameFlag(a.PasscodeRequired, b.PasscodeRequired) && sameFlag(a.UnlockedSinceBoot, b.UnlockedSinceBoot)
}

// A running task keeps the same signal and snapshot across transport changes.
func (w *screenWatch) disconnect() {
	if w.cancel == nil {
		return
	}
	w.mu.Lock()
	w.cancel()
	w.cancel = nil
	w.latest = nil
	w.mu.Unlock()
	select {
	case w.changed <- struct{}{}:
	default:
	}
}

func (s Service) watchScreens(ctx context.Context, watches map[string]*screenWatch, devices []protocol.Device, running map[string]bool, keepSubscriptions ...string) {
	connected := make(map[string]bool, len(devices))
	for i := range devices {
		d := &devices[i]
		source, ok := s.Drivers[d.Platform].(screenDriver)
		if !ok || d.Connection != "connected" || d.HardwareHash != d.ID || !hardwareHash.MatchString(d.ID) {
			continue
		}
		connected[d.ID] = true
		w := watches[d.ID]
		if w == nil {
			w = &screenWatch{changed: make(chan struct{}, 1)}
			watches[d.ID] = w
		}
		if w.cancel == nil || w.device.ConnectionID != d.ConnectionID {
			w.disconnect()
			watchCtx, stop := context.WithCancel(ctx)
			w.device, w.cancel = *d, stop
			go s.monitorScreen(watchCtx, w, *d, source)
		}
		d.Screen = w.snapshot()
	}
	for id, w := range watches {
		if connected[id] || slices.Contains(keepSubscriptions, id) {
			continue
		}
		w.disconnect()
		if !running[id] {
			delete(watches, id)
		}
	}
}

func (s Service) monitorScreen(ctx context.Context, w *screenWatch, device protocol.Device, source screenDriver) {
	hints := make(chan struct{}, 1)
	hint := func() {
		select {
		case hints <- struct{}{}:
		default:
		}
	}
	go func() {
		backoff := time.Second
		for ctx.Err() == nil {
			start := time.Now()
			_ = source.WatchScreen(ctx, device, hint)
			if time.Since(start) > time.Minute {
				backoff = time.Second
			}
			if wait(ctx, backoff) != nil {
				return
			}
			backoff = min(backoff*2, 30*time.Second)
		}
	}()
	reconcile := time.NewTicker(20 * time.Second)
	defer reconcile.Stop()
	for ctx.Err() == nil {
		readCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		current, err := source.ReadScreen(readCtx, device)
		cancel()
		if current != nil && err == nil {
			w.mu.Lock()
			if ctx.Err() != nil {
				w.mu.Unlock()
				return
			}
			changed := !samePhoneScreen(w.latest, current)
			w.latest = current
			w.mu.Unlock()
			if changed {
				select {
				case w.changed <- struct{}{}:
				default:
				}
			}
			if api, ok := s.Cloud.(screenPublisher); ok && changed {
				message := *current
				if status, ok := s.awakeStatus.Load(device.ID); ok {
					message.KeepAwake = status.(string)
				}
				send, stop := context.WithTimeout(ctx, 2*time.Second)
				_ = api.DeviceScreen(send, protocol.ScreenUpdate{HardwareHash: device.HardwareHash, ConnectionID: device.ConnectionID, Screen: message})
				stop()
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-reconcile.C:
		case <-hints:
			// A single button press can produce several keyguard/power events.
			if wait(ctx, 200*time.Millisecond) != nil {
				return
			}
			select {
			case <-hints:
			default:
			}
		}
	}
}
