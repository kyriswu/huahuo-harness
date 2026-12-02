package ios

import (
	"slices"
	"sync"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// Per-process observations from existing device discovery. Only a failed launch
// persists recent timestamps and labels. Endpoint values never leave memory.
type WDARouteHistory struct {
	mu      sync.Mutex
	devices map[string]*observedRoute
	host    []protocol.DiagnosticMoment
}
type observedRoute struct {
	kind, endpoint string
	events         []protocol.DiagnosticMoment
	lastSeen       time.Time
}

func appendMoment(events []protocol.DiagnosticMoment, at time.Time, signal string) []protocol.DiagnosticMoment {
	if len(events) == 8 {
		events = append(events[:0], events[1:]...)
	}
	return append(events, protocol.DiagnosticMoment{At: at.UnixMilli(), Signal: signal})
}

func (h *WDARouteHistory) ObserveInventory(devices []Device) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.observe(devices, time.Now(), hostNetworkChanged())
}

func (h *WDARouteHistory) observe(devices []Device, at time.Time, hostChanged bool) {
	if hostChanged {
		h.host = appendMoment(h.host, at, "mac-network-change")
	}
	if h.devices == nil {
		h.devices = map[string]*observedRoute{}
	}
	for id, r := range h.devices {
		if at.Sub(r.lastSeen) > 15*time.Minute {
			delete(h.devices, id)
		}
	}
	seen := map[string]bool{}
	for _, d := range devices {
		id := d.HardwareHash
		if id == "" {
			continue
		}
		seen[id] = true
		kind := "device-route-unknown"
		switch {
		case d.Connection == Offline:
			kind = "device-offline"
		case d.Connection == Connected && d.DebugTransport == "usb":
			kind = "device-usb"
		case d.Connection == Connected && d.DebugTransport == "wireless":
			kind = "device-wifi"
		}
		r := h.devices[id]
		if r == nil {
			r = &observedRoute{}
			h.devices[id] = r
		}
		r.lastSeen = at
		if kind != r.kind {
			r.events = appendMoment(r.events, at, kind)
		} else if d.WDAEndpoint != "" && r.endpoint != "" && d.WDAEndpoint != r.endpoint {
			r.events = appendMoment(r.events, at, "device-tunnel-changed")
		}
		r.kind, r.endpoint = kind, d.WDAEndpoint
	}
	for id, r := range h.devices {
		if !seen[id] && r.kind != "device-offline" {
			r.events = appendMoment(r.events, at, "device-offline")
			r.kind, r.endpoint = "device-offline", ""
		}
	}
}

func (h *WDARouteHistory) recent(id string, started time.Time) []protocol.DiagnosticMoment {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	events := slices.Clone(h.host)
	if r := h.devices[id]; r != nil {
		events = append(events, r.events...)
	}
	cutoff := started.Add(-10 * time.Minute).UnixMilli()
	return slices.DeleteFunc(events, func(e protocol.DiagnosticMoment) bool { return e.At < cutoff })
}
