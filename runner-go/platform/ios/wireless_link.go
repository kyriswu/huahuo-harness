package ios

import (
	"context"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

// A paired network route that has answered before can detect a short outage
// while CoreDevice is still advertising its old tunnel. CoreDevice-only phones
// keep their existing discovery path.
type wirelessLink struct {
	next   time.Time
	proven bool
	misses int
}

type wirelessProbe func(context.Context, netip.Addr, string) bool

func (c *CoreDeviceInventory) checkWirelessLinks(ctx context.Context, now time.Time, devices []Device, routes muxTransports, canProbe bool, probe wirelessProbe) {
	addresses := make(map[string]netip.Addr)
	wired := make(map[string]bool)
	for route := range routes {
		if route.kind == "USB" {
			wired[route.udid] = true
		} else if route.pairedAddress.IsValid() {
			addresses[route.udid] = route.pairedAddress
		}
	}

	type check struct {
		index int
		link  wirelessLink
		addr  netip.Addr
	}
	next := make(map[string]wirelessLink)
	var due []check
	for i, d := range devices {
		id := strings.ToLower(d.UDID)
		if d.DebugTransport != "wireless" || !isConnectedDevice(d) || wired[id] || slices.Contains(c.hold, d.HardwareHash) {
			continue
		}
		link, addr := c.wireless[id], addresses[id]
		if !addr.IsValid() && !link.proven {
			continue
		}
		next[id] = link
		if canProbe && !now.Before(link.next) {
			due = append(due, check{index: i, link: link, addr: addr})
		}
	}
	// Bound both the cost of a whole fleet going offline and the time one
	// iPhone can delay the other devices' heartbeat. Oldest checks run first.
	slices.SortStableFunc(due, func(a, b check) int { return a.link.next.Compare(b.link.next) })
	batch := due[:min(4, len(due))]
	var wg sync.WaitGroup
	for i := range batch {
		item := &batch[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			link := &item.link
			fallback := ""
			if link.proven && link.misses > 0 {
				fallback = devices[item.index].UDID
			}
			answered := probe(ctx, item.addr, fallback)
			if ctx.Err() != nil {
				return
			}
			link.next = now.Add(3 * time.Second)
			switch {
			case answered:
				link.proven, link.misses = item.addr.IsValid(), 0
			case !link.proven:
				link.next = now.Add(time.Minute)
			default:
				link.misses = min(2, link.misses+1)
				if link.misses == 2 {
					link.next = now.Add(coreDisplayInterval)
				}
			}
		}()
	}
	wg.Wait()
	for _, item := range batch {
		next[strings.ToLower(devices[item.index].UDID)] = item.link
	}
	c.wireless = next
	for i, d := range devices {
		if next[strings.ToLower(d.UDID)].misses >= 2 {
			devices[i].Connection, devices[i].WDAEndpoint = Offline, ""
		}
	}
}

func readWirelessLink(ctx context.Context, addr netip.Addr, fallbackUDID string) bool {
	if addr.IsValid() && pairedPhoneAnswers(ctx, addr) {
		return true
	}
	if fallbackUDID == "" || ctx.Err() != nil {
		return false
	}
	// The paired LAN service can be unavailable while Xcode has a different
	// working route. Ask the selected physical phone once before reporting loss.
	read, stop := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer stop()
	_, err := ReadLockState(read, fallbackUDID)
	return err == nil
}

func pairedPhoneAnswers(ctx context.Context, addr netip.Addr) bool {
	read, stop := context.WithTimeout(ctx, 850*time.Millisecond)
	defer stop()
	conn, err := (&net.Dialer{}).DialContext(read, "tcp", netip.AddrPortFrom(addr, 62078).String())
	if err != nil {
		return false
	}
	defer conn.Close()
	deadline, _ := read.Deadline()
	if conn.SetDeadline(deadline) != nil {
		return false
	}
	_, err = lockdownDisplayValue(conn, "ProductType")
	return err == nil
}
