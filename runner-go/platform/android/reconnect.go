package android

import (
	"context"
	"encoding/json"
	"io"
	"maps"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	wirelessLimit    = 32
	reconnectLimit   = 2
	secureADBService = "_adb-tls-connect._tcp"
)

var wirelessDNSName = regexp.MustCompile(`^adb-[A-Za-z0-9_-]{3,151}(?: \([0-9]{1,3}\))?$`)
var collisionSuffix = regexp.MustCompile(` \([0-9]{1,3}\)$`)
var dnsNonce = regexp.MustCompile(`^[A-Za-z0-9]{1,16}$`)

// WirelessPair pins an explicitly configured numeric IP:port to the hardware
// hash of a device already paired with this Mac.
type WirelessPair struct {
	HardwareHash string `json:"hardwareHash"`
	Endpoint     string `json:"endpoint"`
}

type wirelessGuard struct {
	hash    string
	created time.Time
}

type wirelessState struct {
	mu       sync.Mutex
	saved    map[string]bool
	recent   map[string]string // Last verified numeric route for each enrolled wireless phone.
	selected map[string]string
	guard    map[string]wirelessGuard
	busy     bool
	next     time.Time
	// Only the single reconnect worker advances these cursors.
	round                         uint64
	lastEndpoint                  map[string]string
	firstRouteFailure, nextRepair time.Time

	// Protected by mu. An expired heartbeat cannot authorize a new managed connection.
	hold        map[string]bool
	requested   map[string]bool
	policyUntil time.Time
}

type wirelessCandidate struct {
	instance, endpoint, hash string
	previouslyVerified       bool
}

func readWirelessState(path string) map[string]bool {
	devices := make(map[string]bool)
	stat, err := os.Lstat(path)
	if err != nil || !stat.Mode().IsRegular() || stat.Mode().Perm()&0077 != 0 || stat.Size() > 4096 {
		return devices
	}
	file, err := os.Open(path)
	if err != nil {
		return devices
	}
	defer file.Close()
	output, err := io.ReadAll(io.LimitReader(file, 4097))
	var hashes []string
	if err != nil || len(output) > 4096 || json.Unmarshal(output, &hashes) != nil || len(hashes) > wirelessLimit {
		return devices
	}
	for _, hash := range hashes {
		if !hashPattern.MatchString(hash) {
			return make(map[string]bool)
		}
		devices[hash] = true
	}
	return devices
}

func writeWirelessState(path string, devices map[string]bool) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".android-wireless-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	hashes := make([]string, 0, len(devices))
	for hash := range devices {
		hashes = append(hashes, hash)
	}
	slices.Sort(hashes)
	if err = json.NewEncoder(file).Encode(hashes); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return err
	}
	folder, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer folder.Close()
	return folder.Sync()
}

func (d *Driver) trustedWirelessLocked() map[string]bool {
	if d.wireless.saved == nil {
		d.wireless.saved = readWirelessState(d.options.ReconnectStatePath)
	}
	trusted := make(map[string]bool, len(d.wireless.saved))
	add := func(hash string) {
		if len(trusted) < wirelessLimit && hashPattern.MatchString(hash) {
			trusted[hash] = true
		}
	}
	for _, pair := range d.options.WirelessPairs {
		if wirelessEndpoint(pair.Endpoint) != "" {
			add(pair.HardwareHash)
		}
	}
	for _, hash := range d.options.TrustedWirelessHardware {
		add(hash)
	}
	for hash := range d.wireless.saved {
		add(hash)
	}
	return trusted
}

func (d *Driver) trustedWireless() map[string]bool {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	return d.trustedWirelessLocked()
}

// RestoreWirelessRoute reuses this Runner's existing preparation receipt when
// a paired phone temporarily stops advertising after the Mac changes networks.
func (d *Driver) RestoreWirelessRoute(hash, route string) {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	if hashPattern.MatchString(hash) && wirelessEndpoint(route) != "" && d.trustedWirelessLocked()[hash] {
		d.rememberWirelessLocked(hash, route)
	}
}

func (d *Driver) rememberWirelessLocked(hash, route string) {
	endpoint := wirelessEndpoint(route)
	if endpoint == "" {
		return
	}
	if d.wireless.recent == nil {
		d.wireless.recent = make(map[string]string)
	}
	if len(d.wireless.recent) < wirelessLimit || d.wireless.recent[hash] != "" {
		d.wireless.recent[hash] = endpoint
	}
}

// SetReconnectPolicy updates the existing background scan. It never disconnects a transport.
// A nil hold list means the server predates managed wireless reconnection.
func (d *Driver) SetReconnectPolicy(hold, requested []string) {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	d.wireless.hold = make(map[string]bool, len(hold))
	for _, hash := range hold {
		d.wireless.hold[hash] = true
	}
	wanted := make(map[string]bool, len(requested))
	for _, hash := range requested {
		if hashPattern.MatchString(hash) && !d.wireless.hold[hash] {
			wanted[hash] = true
			if !d.wireless.requested[hash] {
				d.wireless.next = time.Time{}
			}
		}
	}
	d.wireless.requested = wanted
	d.wireless.policyUntil = time.Time{}
	if hold != nil {
		d.wireless.policyUntil = time.Now().Add(30 * time.Second)
	}
}

func wirelessEndpoint(input string) string {
	endpoint, err := netip.ParseAddrPort(input)
	if err != nil || endpoint.Port() == 0 || endpoint.Addr().Zone() != "" || !endpoint.Addr().IsGlobalUnicast() {
		return ""
	}
	return netip.AddrPortFrom(endpoint.Addr().Unmap(), endpoint.Port()).String()
}

func hardwareForDNS(instance string, trusted map[string]bool) string {
	if !wirelessDNSName.MatchString(instance) {
		return ""
	}
	serial := collisionSuffix.ReplaceAllString(strings.TrimPrefix(instance, "adb-"), "")
	full := AndroidHardwareHash(serial)
	short := ""
	if prefix, suffix, exists := strings.Cut(serial, "-"); exists {
		// The Android service number is a suffix. A serial itself can contain dashes.
		if at := strings.LastIndexByte(serial, '-'); at > len(prefix) {
			prefix, suffix = serial[:at], serial[at+1:]
		}
		if dnsNonce.MatchString(suffix) {
			short = AndroidHardwareHash(prefix)
		}
	}
	switch {
	case trusted[full] && !trusted[short]:
		return full
	case trusted[short] && !trusted[full]:
		return short
	default:
		return ""
	}
}

func IsWirelessRoute(route string) bool {
	return wirelessEndpoint(route) != "" || strings.HasSuffix(strings.TrimSuffix(route, "."), "."+secureADBService)
}

func verifiedWireless(device Device) bool {
	if device.USB || device.Connection != "connected" || !hashPattern.MatchString(device.HardwareHash) {
		return false
	}
	if wirelessEndpoint(device.ConnectionID) != "" {
		return true
	}
	instance, ok := strings.CutSuffix(strings.TrimSuffix(device.ConnectionID, "."), "."+secureADBService)
	return ok && hardwareForDNS(instance, map[string]bool{device.HardwareHash: true}) == device.HardwareHash
}

func (d *Driver) observeWireless(ctx context.Context, devices, routes []Device) {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	trusted := d.trustedWirelessLocked()
	for hash := range d.wireless.requested {
		trusted[hash] = true
	}
	for hash := range d.wireless.hold {
		delete(trusted, hash)
	}
	changed := false
	now := time.Now()
	existingRoutes := make(map[string]bool, len(routes))
	for _, route := range routes {
		existingRoutes[route.ConnectionID] = true
	}
	for route, guard := range d.wireless.guard {
		if !existingRoutes[route] && now.Sub(guard.created) > time.Minute {
			delete(d.wireless.guard, route)
		}
	}
	for _, device := range devices {
		hash := device.HardwareHash
		if device.Connection == "connected" && hash != "" {
			delete(trusted, hash)
		}
		if device.IdentityUnconfirmed {
			delete(trusted, device.ID)
		}
		if verifiedWireless(device) {
			d.rememberWirelessLocked(hash, device.ConnectionID)
			if !d.wireless.saved[hash] && len(d.wireless.saved) < wirelessLimit {
				d.wireless.saved[hash] = true
				changed = true
			}
		}
	}
	if changed {
		_ = writeWirelessState(d.options.ReconnectStatePath, d.wireless.saved)
	}
	if len(trusted) == 0 || d.wireless.busy || now.Before(d.wireless.next) || ctx.Err() != nil ||
		(!d.wireless.policyUntil.IsZero() && !now.Before(d.wireless.policyUntil)) {
		return
	}
	d.wireless.busy, d.wireless.next = true, now.Add(12*time.Second)
	go func() {
		defer func() {
			d.wireless.mu.Lock()
			d.wireless.busy = false
			d.wireless.mu.Unlock()
		}()
		request, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		d.reconnectWireless(request, trusted)
	}()
}

func (d *Driver) uniqueDevices(devices []Device) []Device {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	selected := make(map[string]string)
	positions := make(map[string]int)
	priority := func(device Device) int {
		if device.Connection != "connected" {
			return 0
		}
		if device.IdentityUnconfirmed {
			return 0
		}
		if d.wireless.selected[device.ID] == device.ConnectionID {
			return 3
		}
		// Keep a live route stable. For a fresh choice prefer a verified USB attachment.
		if device.USB {
			return 2
		}
		return 1
	}
	result := make([]Device, 0, len(devices))
	for _, device := range devices {
		index, present := positions[device.ID]
		if !present {
			positions[device.ID] = len(result)
			result = append(result, device)
		} else if before := result[index]; priority(device) > priority(before) ||
			(priority(device) == priority(before) && device.ConnectionID < before.ConnectionID) {
			result[index] = device
		}
	}
	for _, device := range result {
		if device.HardwareHash != "" || device.IdentityUnconfirmed {
			selected[device.ID] = device.ConnectionID
		}
	}
	d.wireless.selected = selected
	return result
}

func (d *Driver) canHoldIdentity(endpoint, hash string) bool {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	guard, guarded := d.wireless.guard[endpoint]
	return d.wireless.selected[hash] == endpoint && (!guarded || guard.hash == hash)
}

func (d *Driver) wirelessRouteMatches(endpoint, hash string) bool {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	guard, guarded := d.wireless.guard[endpoint]
	return !guarded || guard.hash == hash
}

func (d *Driver) setRouteGuard(endpoint, hash string) bool {
	d.wireless.mu.Lock()
	defer d.wireless.mu.Unlock()
	if d.wireless.guard == nil {
		d.wireless.guard = make(map[string]wirelessGuard)
	}
	guard, known := d.wireless.guard[endpoint]
	if d.wireless.hold[hash] || (!d.wireless.policyUntil.IsZero() && !time.Now().Before(d.wireless.policyUntil)) {
		return false
	}
	if (known && guard.hash != hash) || (!known && len(d.wireless.guard) >= 2*wirelessLimit) {
		return false
	}
	d.wireless.guard[endpoint] = wirelessGuard{hash, time.Now()}
	return true
}

func parseMDNSServices(output []byte) []wirelessCandidate {
	var candidates []wirelessCandidate
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.Fields(line)
		n := len(fields)
		if n < 3 || strings.TrimSuffix(fields[n-2], ".") != secureADBService {
			continue
		}
		instance, endpoint := strings.Join(fields[:n-2], " "), wirelessEndpoint(fields[n-1])
		if endpoint != "" && wirelessDNSName.MatchString(instance) {
			candidates = append(candidates, wirelessCandidate{instance: instance, endpoint: endpoint})
		}
	}
	return candidates
}

func (d *Driver) reconnectWireless(ctx context.Context, missing map[string]bool) {
	if ctx.Err() != nil || len(missing) == 0 {
		return
	}
	data, _ := d.run(ctx, listLimit, time.Second, d.options.ADBPath, "mdns", "services")
	candidates := parseMDNSServices(data)
	available := map[string]bool{}
	instances := map[string][]string{}
	for _, c := range candidates {
		if h := hardwareForDNS(c.instance, missing); h != "" {
			available[h] = true
		}
	}
	// ADB and Bonjour can see different devices on the same Wi-Fi.
	if d.bonjourRun != nil && len(available) < len(missing) {
		for _, instance := range browseBonjour(d.bonjour(ctx, "-B", secureADBService, "local"), missing) {
			h := hardwareForDNS(instance, missing)
			instances[h] = append(instances[h], instance)
			available[h] = true
		}
	}
	var pinned []wirelessCandidate
	d.wireless.mu.Lock()
	for hash := range missing {
		if endpoint := d.wireless.recent[hash]; endpoint != "" {
			available[hash] = true
			pinned = append(pinned, wirelessCandidate{endpoint: endpoint, hash: hash, previouslyVerified: true})
		}
	}
	d.wireless.mu.Unlock()
	for _, pair := range d.options.WirelessPairs {
		if endpoint := wirelessEndpoint(pair.Endpoint); endpoint != "" && missing[pair.HardwareHash] {
			available[pair.HardwareHash] = true
			pinned = append(pinned, wirelessCandidate{endpoint: endpoint, hash: pair.HardwareHash})
		}
	}
	ids := slices.Sorted(maps.Keys(available))
	if len(ids) == 0 {
		return
	}
	round := d.wireless.round
	d.wireless.round++
	start := int(round % uint64(len(ids)))
	ids = slices.Concat(ids[start:], ids[:start])
	d.wireless.mu.Lock()
	manual := slices.IndexFunc(ids, func(hash string) bool { return d.wireless.requested[hash] })
	d.wireless.mu.Unlock()
	if manual > 0 {
		hash := ids[manual]
		copy(ids[1:manual+1], ids[:manual])
		ids[0] = hash
	}
	ids = ids[:min(reconnectLimit, len(ids))]
	for _, h := range ids {
		if names := instances[h]; len(names) > 0 {
			// Bonjour sometimes adds "(2)" when a phone roams. Give each alias a turn.
			name := names[(round/uint64(len(available)))%uint64(len(names))]
			candidates = append(candidates, d.bonjourCandidates(ctx, name)...)
		}
	}
	// Try advertised endpoints before an old pinned port. Never use an endpoint
	// advertised for two identities, including an untrusted identity.
	candidates = append(candidates, pinned...)
	owner := map[string]string{}
	group := map[string][]wirelessCandidate{}
	for _, c := range candidates {
		if c.hash == "" {
			c.hash = hardwareForDNS(c.instance, missing)
		}
		if previous, seen := owner[c.endpoint]; seen {
			if previous != c.hash {
				owner[c.endpoint] = ""
			}
			continue
		}
		owner[c.endpoint] = c.hash
		if c.hash != "" {
			group[c.hash] = append(group[c.hash], c)
		}
	}
	if d.wireless.lastEndpoint == nil {
		d.wireless.lastEndpoint = map[string]string{}
	}
	for hash := range d.wireless.lastEndpoint {
		if !missing[hash] {
			delete(d.wireless.lastEndpoint, hash)
		}
	}
	for _, h := range ids {
		routes := group[h]
		last := slices.IndexFunc(routes, func(c wirelessCandidate) bool { return c.endpoint == d.wireless.lastEndpoint[h] })
		if last >= 0 {
			routes = slices.Concat(routes[last+1:], routes[:last+1])
		}
		budget := reconnectLimit - len(ids) + 1
		for _, c := range routes {
			if owner[c.endpoint] != h || ctx.Err() != nil {
				continue
			}
			started, connected := d.connectWirelessCandidate(ctx, c)
			if started {
				d.wireless.lastEndpoint[h] = c.endpoint
				budget--
			}
			if connected || budget == 0 {
				break
			}
		}
	}
}

func singleWirelessRoute(routes []Device, endpoint string) (Device, bool) {
	var result Device
	for _, route := range routes {
		if route.ConnectionID != endpoint {
			continue
		}
		if result.ConnectionID != "" || route.TransportID == "" {
			return Device{}, false
		}
		result = route
	}
	return result, result.ConnectionID != ""
}

func (d *Driver) connectWirelessCandidate(ctx context.Context, candidate wirelessCandidate) (started, connected bool) {
	before, err := d.routes(ctx)
	if err != nil {
		return false, false
	}
	for n, route := range before {
		if route.ConnectionID == candidate.endpoint {
			return false, false
		}
		if n < 4 && route.Connection == "connected" && route.TransportID != "" {
			probe, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
			bound := Session{driver: d, connectionID: route.ConnectionID, transportID: route.TransportID}
			current := d.probe(probe, &bound)
			cancel()
			if current == candidate.hash && d.wirelessRouteMatches(route.ConnectionID, current) {
				return false, true
			}
		}
	}
	if ctx.Err() != nil || !d.setRouteGuard(candidate.endpoint, candidate.hash) {
		return false, false
	}
	return true, d.connectVerifiedEndpoint(ctx, candidate.endpoint, candidate.instance != "" || candidate.previouslyVerified, func(route Device) bool {
		bound := Session{driver: d, connectionID: route.ConnectionID, transportID: route.TransportID}
		return d.probe(ctx, &bound) == candidate.hash
	})
}

func (d *Driver) connectVerifiedEndpoint(ctx context.Context, endpoint string, knownRoute bool, verify func(Device) bool) bool {
	output, err := d.run(ctx, smallLimit, 1400*time.Millisecond, d.options.ADBPath, "connect", endpoint)
	if err != nil || ctx.Err() != nil {
		return false
	}
	message := strings.TrimSpace(string(output))
	if knownRoute && d.bonjourRun != nil && (strings.HasSuffix(message, ": No route to host") || strings.HasSuffix(message, ": Network is unreachable")) {
		d.repairIdleADB(ctx, endpoint)
	}
	owned := message == "connected to "+endpoint
	if !owned && message != "already connected to "+endpoint {
		return false
	}
	after, err := d.routes(ctx)
	if err != nil {
		return false
	}
	route, unique := singleWirelessRoute(after, endpoint)
	if !unique {
		return false
	}
	if route.Connection == "connected" && verify(route) && ctx.Err() == nil {
		return true
	}
	// Disconnect only a transport this exact ADB command created. Recheck its
	// numeric route to avoid disturbing an operator's replacement connection.
	if owned && ctx.Err() == nil {
		fresh, err := d.routes(ctx)
		if now, unique := singleWirelessRoute(fresh, endpoint); err == nil && unique && now.TransportID == route.TransportID {
			_, _ = d.run(ctx, smallLimit, time.Second, d.options.ADBPath, "disconnect", endpoint)
		}
	}
	return false
}
