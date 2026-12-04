package ios

import (
	"context"
	"errors"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

// CoreDevice-only devices may not appear in usbmuxd. Read CoreDevice again
// after two heartbeat intervals even if the local transport list is unchanged.
const coreDisplayInterval = 6 * time.Second

type muxTransport struct {
	udid, kind, session, address, iface string
	pairedAddress                       netip.Addr
}

type muxTransports map[muxTransport]bool

// Read USB and network attachment hints directly from the local muxer. These
// values are never used to identify an authorized device or as a WDA endpoint.
func readMuxTransports(ctx context.Context) (muxTransports, error) {
	ctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	data, err := readMuxInventory(ctx)
	if err != nil {
		return nil, err
	}
	return muxTransportList(data)
}

func muxTransportList(data []byte) (muxTransports, error) {
	rows, err := muxRows(data)
	if err != nil {
		return nil, err
	}
	transports := make(muxTransports, len(rows))
	paired := make(map[string]netip.Addr)
	for _, device := range muxWiFiDevices(rows) {
		paired[strings.ToLower(device.UDID)] = device.pairedAddress
	}
	for _, row := range rows {
		fields := row.fields()
		props := fields["Properties"].fields()
		udid := muxUDID(props["SerialNumber"].scalar("string"))
		kind := props["ConnectionType"].scalar("string")
		if udid == "" || (kind != "USB" && kind != "Network") {
			return nil, errors.New("unrecognized iPhone transport in macOS inventory")
		}
		transports[muxTransport{udid: strings.ToLower(udid), kind: kind,
			session: fields["DeviceID"].scalar("integer"), address: props["NetworkAddress"].scalar("data"),
			iface: props["InterfaceIndex"].scalar("integer"), pairedAddress: paired[strings.ToLower(udid)]}] = true
	}
	return transports, nil
}

// Do not reuse a snapshot while an attach/detach is still propagating between
// the two services or a device is waiting for authorization.
func (t muxTransports) agreesWith(devices []Device) bool {
	attached := make(map[string]bool, len(t))
	for route := range t {
		attached[route.udid] = true
	}
	for _, d := range devices {
		id := strings.ToLower(d.UDID)
		if d.Connection == Offline && !attached[id] {
			continue
		}
		if d.Connection != Connected || !attached[id] {
			return false
		}
		delete(attached, id)
	}
	return len(attached) == 0
}

// CoreDeviceInventory caches only discovery for display and heartbeats. The
// execution and preparation paths still resolve their route through Discover.
type CoreDeviceInventory struct {
	mu                     sync.Mutex
	policyMu               sync.Mutex
	WaitForReconnectPolicy bool
	policyUntil            time.Time
	hold, requested        []string
	nextProbe              uint64
	devices                []Device
	transports             muxTransports
	nextRead               time.Time
	wireless               map[string]wirelessLink
}

func (c *CoreDeviceInventory) Discover(ctx context.Context) ([]Device, error) {
	return c.discover(ctx, time.Now, readMuxTransports, c.DiscoverFresh, readWirelessLink)
}

func (c *CoreDeviceInventory) SetReconnectPolicy(hold, requested []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.policyMu.Lock()
	defer c.policyMu.Unlock()
	if c.WaitForReconnectPolicy || !slices.Equal(c.hold, hold) || !slices.Equal(c.requested, requested) {
		c.nextRead = time.Time{}
	}
	c.WaitForReconnectPolicy = false
	c.hold, c.requested = hold, requested
	c.policyUntil = time.Time{}
	if hold != nil {
		c.policyUntil = time.Now().Add(30 * time.Second)
	}
}

func (c *CoreDeviceInventory) DiscoverFresh(ctx context.Context) ([]Device, error) {
	if !CoreDeviceAvailable(ctx) && LegacyToolAvailable() {
		return withLegacyDevices(ctx, nil, nil)
	}
	// Snapshot the selection; task workers must not serialize their device reads.
	c.policyMu.Lock()
	hold, requested, turn := c.hold, c.requested, c.nextProbe
	c.nextProbe++
	wait := c.WaitForReconnectPolicy || (!c.policyUntil.IsZero() && time.Now().After(c.policyUntil))
	c.policyMu.Unlock()
	devices, err := discoverWithPolicy(ctx, runCoreDevice, hold, requested, turn, wait)
	return withLegacyDevices(ctx, devices, err)
}

func (c *CoreDeviceInventory) discover(ctx context.Context, now func() time.Time, hints func(context.Context) (muxTransports, error), full func(context.Context) ([]Device, error), probe wirelessProbe) ([]Device, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	transports, err := hints(ctx)
	start := now()
	devices := slices.Clone(c.devices)
	if err != nil || !start.Before(c.nextRead) || !maps.Equal(transports, c.transports) {
		c.nextRead = time.Time{}
		var readErr error
		devices, readErr = full(ctx)
		if readErr != nil {
			return nil, readErr
		}
		if err == nil && transports.agreesWith(devices) {
			c.devices, c.transports = slices.Clone(devices), transports
			c.nextRead = start.Add(coreDisplayInterval)
		}
	}
	canProbe := err == nil && !c.WaitForReconnectPolicy && (c.policyUntil.IsZero() || start.Before(c.policyUntil))
	c.checkWirelessLinks(ctx, start, devices, transports, canProbe, probe)
	return devices, ctx.Err()
}
