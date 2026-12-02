package runner

import (
	"context"
	"sync/atomic"
)

// UpdateDrain reserves the next idle point for the desktop updater. The
// scheduling loop alone may acknowledge it, after accounting for every claim.
type UpdateDrain struct {
	owner   atomic.Pointer[drainReservation]
	changed chan struct{}
}

type drainReservation struct {
	ready    chan struct{}
	released chan struct{}
}

func NewUpdateDrain() *UpdateDrain {
	return &UpdateDrain{changed: make(chan struct{}, 1)}
}

// Reserve binds the reservation to one control connection. Calling release
// before or after readiness lets scheduling resume when that client goes away.
func (d *UpdateDrain) Reserve() (ready <-chan struct{}, release func(), ok bool) {
	if d == nil {
		return nil, nil, false
	}
	r := &drainReservation{ready: make(chan struct{}), released: make(chan struct{})}
	if !d.owner.CompareAndSwap(nil, r) {
		return nil, nil, false
	}
	d.notify()
	return r.ready, func() {
		if d.owner.CompareAndSwap(r, nil) {
			close(r.released)
			d.notify()
		}
	}, true
}

func (d *UpdateDrain) notify() {
	select {
	case d.changed <- struct{}{}:
	default:
	}
}

func (d *UpdateDrain) requested() bool {
	return d != nil && d.owner.Load() != nil
}

func (d *UpdateDrain) holdAtIdle(ctx context.Context) {
	if d == nil {
		return
	}
	for ctx.Err() == nil {
		r := d.owner.Load()
		if r == nil {
			return
		}
		close(r.ready)
		select {
		case <-r.released:
		case <-ctx.Done():
			return
		}
	}
}
