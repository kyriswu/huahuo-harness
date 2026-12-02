package runner

import (
	"slices"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type recentDevice struct {
	device protocol.Device
	seen   time.Time
}

// Match the cloud's normal device freshness window. A failed enumeration
// must not keep a transport or its watcher current indefinitely.
func (r recentDevice) stillConnected(now time.Time) bool {
	return r.device.Connection == "connected" && now.Sub(r.seen) < 45*time.Second
}

func keepScreenSubscriptions(previous map[string]recentDevice, failed []string, now time.Time, reports ...protocol.Device) []string {
	var ids []string
	if len(failed) != 0 {
		for id, item := range previous {
			if slices.Contains(failed, item.device.Platform) && item.stillConnected(now) {
				ids = append(ids, id)
			}
		}
	}
	for _, d := range reports {
		if item, ok := previous[d.ID]; d.IdentityUnconfirmed && ok && item.device.ConnectionID == d.ConnectionID && item.stillConnected(now) {
			ids = append(ids, d.ID)
		}
	}
	return ids
}

// Only a successful enumeration can confirm a disappearance. During a failed
// scan the menu can show its last observation briefly, but it is never sent as
// a fresh device or used to claim work.
func reconcileInventory(devices []protocol.Device, present map[string]protocol.Device, previous map[string]recentDevice, failed []string, now time.Time) (heartbeat, menu []protocol.Device) {
	heartbeat = devices
	for id, item := range previous {
		d := item.device
		if _, ok := present[id]; ok {
			continue
		}
		if slices.Contains(failed, d.Platform) {
			if item.stillConnected(now) {
				menu = append(menu, d)
				continue
			}
		} else if d.Connection != "offline" && len(heartbeat) < 32 {
			d.Connection, d.Readiness, d.Screen = "offline", "unverified", nil
			heartbeat = append(heartbeat, d)
		}
		delete(previous, id)
	}
	for _, d := range devices {
		if !d.IdentityUnconfirmed {
			previous[d.ID] = recentDevice{device: d, seen: now}
		}
	}
	if len(menu) == 0 {
		return heartbeat, devices
	}
	return heartbeat, append(menu, devices...)
}
