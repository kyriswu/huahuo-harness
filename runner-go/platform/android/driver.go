package android

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

const (
	listLimit        = 128 * 1024
	smallLimit       = 32 * 1024
	commandTimeout   = 4 * time.Second
	metadataTTL      = 5 * time.Minute
	inventoryBudget  = 12 * time.Second
	inventoryWorkers = 4
	identityGrace    = 45 * time.Second
)

type diagnosticError struct{ code, message string }

func (e diagnosticError) Error() string                 { return e.message }
func (e diagnosticError) AndroidDiagnosticCode() string { return e.code }

var (
	ErrADB         error = diagnosticError{"command-failed", "ADB command failed"}
	ErrIdentity          = errors.New("Android hardware identity could not be verified")
	ErrForeground        = errors.New("expected Android app is not in the foreground")
	ErrOutputLimit       = errors.New("device command exceeded its output limit")
)

var (
	serialPattern     = regexp.MustCompile(`(?i)^[a-z0-9_-]{3,128}$`)
	badSerial         = regexp.MustCompile(`(?i)^(unknown|null|none|0+)$`)
	hashPattern       = regexp.MustCompile(`^[a-f0-9]{64}$`)
	deviceLine        = regexp.MustCompile(`^(adb-\S+(?: \(\d+\))?\._adb-tls-connect\._tcp\.?|\S+)\s+(\S+)(?:\s+(.*))?$`)
	regularConnection = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
	routeID           = regexp.MustCompile(`^[A-Za-z0-9\[][A-Za-z0-9_.:\[\]-]{0,191}$`)
	mdnsCollision     = regexp.MustCompile(`^(adb-\S+) \(\d+\)(\._adb-tls-connect\._tcp\.?)$`)
	emulatorPattern   = regexp.MustCompile(`^emulator-\d+$`)
	packagePattern    = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`)
)

type Command func(ctx context.Context, maxOutputBytes int, binary string, args ...string) ([]byte, error)

type Options struct {
	helperKey               []byte
	HelperAPKDir            string
	ADBPath                 string
	NodeID                  string
	EmulatorID              string
	Run                     Command
	ReconnectStatePath      string
	WaitForReconnectPolicy  bool
	TrustedWirelessHardware []string
	WirelessPairs           []WirelessPair
}

type Driver struct {
	helperBundle   func() (helperBundle, error)
	helperMu       sync.Mutex
	helperReceipts map[string]helperReceipt
	pendingOwners  map[string]string
	options        Options
	wireless       wirelessState
	bonjourRun     Command

	discoverMu    sync.Mutex
	metadata      map[metadataKey]deviceMetadata
	nextTransport int
}

type metadataKey struct {
	connection, transport string
}

type deviceMetadata struct {
	hardware, name, version string
	expires, verifiedAt     time.Time
}

type Device struct {
	ID                  string
	HardwareHash        string
	ConnectionID        string
	TransportID         string
	IdentityUnconfirmed bool
	Model               string
	Name                string
	OSVersion           string
	Connection          string
	USB                 bool
}

type Session struct {
	helperChecked      bool
	documentFrame      atomic.Pointer[DocumentFrame]
	caseOwner          string
	caseCtx            context.Context
	helperRecoveryNote string
	extended           *extendedUI
	driver             *Driver
	connectionID       string
	transportID        string
	hardwareHash       string
}

func New(options Options) *Driver {
	if options.ADBPath == "" {
		options.ADBPath = locateADB()
	}
	if options.NodeID == "" {
		options.NodeID = "huahuo-mac"
	}
	if options.Run == nil {
		options.Run = ExecCommand
	}
	driver := &Driver{options: options, helperBundle: sync.OnceValues(func() (helperBundle, error) {
		return readHelperBundle(options.HelperAPKDir)
	})}
	if options.WaitForReconnectPolicy {
		driver.wireless.policyUntil = time.Unix(1, 0)
	}
	if runtime.GOOS == "darwin" && options.ReconnectStatePath != "" {
		driver.bonjourRun = collectBonjourOutput
	}
	return driver
}

func sdkRoots() []string {
	roots := []string{os.Getenv("ANDROID_HOME"), os.Getenv("ANDROID_SDK_ROOT")}
	if home, err := os.UserHomeDir(); err == nil {
		roots = append(roots, filepath.Join(home, "Library", "Android", "sdk"))
	}
	return roots
}

func executable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0
}

func locateADB() string {
	for _, path := range sdkRoots() {
		if path != "" {
			adb := filepath.Join(path, "platform-tools", "adb")
			if executable(adb) {
				return adb
			}
		}
	}
	return "adb"
}

func hardwareDigest(identity string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(identity)))
}

// AndroidHardwareHash preserves the case-sensitive serial digest used by existing devices.
func AndroidHardwareHash(serial string) string {
	if !serialPattern.MatchString(serial) || badSerial.MatchString(serial) {
		return ""
	}
	return hardwareDigest(serial)
}

func EmulatorHardwareHash(nodeID, serial string) string {
	return hardwareDigest("android-emulator:" + nodeID + ":" + serial)
}

type boundedOutput struct {
	buffer   bytes.Buffer
	limit    int
	overflow bool
}

func (b *boundedOutput) Write(p []byte) (int, error) {
	if len(p) > b.limit-b.buffer.Len() {
		b.overflow = true
		return 0, ErrOutputLimit
	}
	return b.buffer.Write(p)
}

func ExecCommand(ctx context.Context, maxOutputBytes int, binary string, args ...string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if maxOutputBytes <= 0 {
		return nil, ErrOutputLimit
	}
	stdout := boundedOutput{limit: maxOutputBytes}
	command := exec.CommandContext(ctx, binary, args...)
	command.Stdout = &stdout
	command.Stderr = io.Discard
	install := len(args) >= 3 && args[0] == "-t" && args[2] == "install"
	if install {
		command.Stderr = &stdout
	}
	command.WaitDelay = time.Second
	err := command.Run()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if stdout.overflow {
		return nil, ErrOutputLimit
	}
	if err != nil {
		if install && apkInstallCancelled(stdout.buffer.Bytes()) {
			return nil, ErrAPKInstallCancelled
		}
		if install && bytes.Contains(stdout.buffer.Bytes(), []byte("Failure [INSTALL_FAILED_USER_RESTRICTED")) {
			return nil, ErrAPKInstallRestricted
		}
		return nil, ErrADB
	}
	return stdout.buffer.Bytes(), nil
}

func (d *Driver) run(ctx context.Context, limit int, timeout time.Duration, binary string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	output, err := d.options.Run(ctx, limit, binary, args...)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if len(output) > limit || errors.Is(err, ErrOutputLimit) {
		return nil, ErrOutputLimit
	}
	if errors.Is(err, ErrAPKInstallCancelled) {
		return nil, ErrAPKInstallCancelled
	}
	if errors.Is(err, ErrAPKInstallRestricted) {
		return nil, ErrAPKInstallRestricted
	}
	if err != nil {
		return nil, ErrADB
	}
	return output, nil
}

func validTransport(value string) bool {
	id, err := strconv.ParseUint(value, 10, 64)
	return err == nil && id > 0 && strconv.FormatUint(id, 10) == value
}

func parseDevices(output []byte, emulator string) ([]Device, error) {
	if emulator != "" && !emulatorPattern.MatchString(emulator) {
		return nil, errors.New("Android emulator selection must be an exact emulator serial")
	}
	lines := strings.Split(strings.ReplaceAll(string(output), "\r\n", "\n"), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) != "List of devices attached" {
		return nil, errors.New("unexpected ADB device inventory")
	}
	var result []Device
	for _, line := range lines[1:] {
		match := deviceLine.FindStringSubmatch(strings.TrimSpace(line))
		if match == nil {
			continue
		}
		connection := match[1]
		normalized := mdnsCollision.ReplaceAllString(connection, "$1$2")
		if !routeID.MatchString(normalized) || (emulatorPattern.MatchString(normalized) && connection != emulator) {
			continue
		}
		device := Device{ID: normalized, ConnectionID: connection, Model: "Unknown Android device", Connection: "offline"}
		if !regularConnection.MatchString(device.ID) {
			device.ID = "android-route-" + hardwareDigest(connection)[:20]
		}
		switch match[2] {
		case "device":
			device.Connection = "connected"
		case "unauthorized", "authorizing":
			device.Connection = "unauthorized"
		}
		transportTags := 0
		for _, item := range strings.Fields(match[3]) {
			switch {
			case strings.HasPrefix(item, "model:"):
				if model := humanName(strings.ReplaceAll(strings.TrimPrefix(item, "model:"), "_", " "), 150); model != "" {
					device.Model = model
				}
			case strings.HasPrefix(item, "transport_id:"):
				transportTags++
				id := strings.TrimPrefix(item, "transport_id:")
				if validTransport(id) {
					device.TransportID = id
				}
			case strings.HasPrefix(item, "usb:"):
				device.USB = true
			}
		}
		if transportTags != 1 {
			device.TransportID = ""
		}
		result = append(result, device)
	}
	return result, nil
}

func (d *Driver) routes(ctx context.Context) ([]Device, error) {
	output, err := d.run(ctx, listLimit, commandTimeout, d.options.ADBPath, "devices", "-l")
	if err != nil {
		return nil, err
	}
	return parseDevices(output, d.options.EmulatorID)
}

func humanName(value string, limit int) string {
	runes := []rune(strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, value)))
	units := 0
	for index, r := range runes {
		units++
		if r > 0xffff {
			units++
		}
		if units > limit {
			runes = runes[:index]
			break
		}
	}
	return strings.TrimSpace(string(runes))
}

func (d *Driver) readHardware(ctx context.Context, session *Session) (string, error) {
	if session.connectionID == d.options.EmulatorID && emulatorPattern.MatchString(session.connectionID) {
		value, err := session.command(ctx, smallLimit, commandTimeout, "get-serialno")
		if err != nil {
			return "", err
		}
		if strings.TrimSpace(string(value)) == session.connectionID {
			return EmulatorHardwareHash(d.options.NodeID, session.connectionID), nil
		}
		return "", ErrIdentity
	}
	value, err := session.command(ctx, smallLimit, commandTimeout, "shell", "getprop", "ro.serialno")
	if err != nil {
		return "", err
	}
	if hash := AndroidHardwareHash(strings.TrimSpace(string(value))); hash != "" {
		return hash, nil
	}
	return "", ErrIdentity
}

func (d *Driver) probe(ctx context.Context, session *Session) string {
	hash, _ := d.readHardware(ctx, session)
	return hash
}

func (d *Driver) inspectRoute(ctx context.Context, device Device, cached deviceMetadata) (Device, deviceMetadata) {
	session := &Session{driver: d, connectionID: device.ConnectionID, transportID: device.TransportID}
	unverified := func(err error) (Device, deviceMetadata) {
		// A recent serial read on this exact ADB transport can keep an existing lease
		// alive. HardwareHash remains empty: this report cannot authorize any work.
		if err != nil && !errors.Is(err, ErrIdentity) && cached.hardware != "" && time.Since(cached.verifiedAt) < identityGrace && d.canHoldIdentity(device.ConnectionID, cached.hardware) {
			device.ID, device.IdentityUnconfirmed = cached.hardware, true
			return device, cached
		}
		if !d.wirelessRouteMatches(device.ConnectionID, "") {
			return Device{}, deviceMetadata{}
		}
		return device, deviceMetadata{}
	}
	hash, err := d.readHardware(ctx, session)
	if err != nil {
		return unverified(err)
	}
	if !d.wirelessRouteMatches(device.ConnectionID, hash) {
		return Device{}, deviceMetadata{}
	}
	if cached.hardware != hash {
		cached = deviceMetadata{}
	}
	metadata := cached
	if !time.Now().Before(metadata.expires) {
		// Optional labels may wait for a scan with room to read and verify them.
		deadline, hasDeadline := ctx.Deadline()
		if !hasDeadline || time.Until(deadline) >= 2*commandTimeout {
			version, versionErr := session.command(ctx, smallLimit, 2*time.Second, "shell", "getprop", "ro.build.version.release")
			name, nameErr := session.command(ctx, smallLimit, 2*time.Second, "shell", "settings", "get", "global", "device_name")
			after, err := d.readHardware(ctx, session)
			if err != nil || after != hash {
				return unverified(err)
			}
			if !d.wirelessRouteMatches(device.ConnectionID, hash) {
				return Device{}, deviceMetadata{}
			}
			metadata.name, metadata.version = humanName(string(name), 128), humanName(string(version), 50)
			if metadata.name == "null" {
				metadata.name = ""
			}
			if versionErr == nil && nameErr == nil && metadata.version != "" {
				metadata.expires = time.Now().Add(metadataTTL)
			}
		}
	}
	metadata.hardware, metadata.verifiedAt = hash, time.Now()
	device.HardwareHash, device.ID = hash, hash
	device.Name, device.OSVersion = metadata.name, metadata.version
	return device, metadata
}

func (d *Driver) Discover(ctx context.Context) ([]Device, error) {
	return d.discover(ctx, inventoryBudget)
}

func (d *Driver) discover(ctx context.Context, budget time.Duration) ([]Device, error) {
	d.discoverMu.Lock()
	defer d.discoverMu.Unlock()
	routes, err := d.routes(ctx)
	if err != nil {
		d.metadata = nil
		return nil, err
	}

	// A slow phone must not hold the node's heartbeat behind serial reads on
	// every sibling. Keep commands bounded and rotate admission after a timeout.
	devices := append([]Device(nil), routes...)
	probes := make([]int, 0, len(devices))
	for i, device := range routes {
		if device.Connection == "connected" && device.TransportID != "" {
			probes = append(probes, i)
		} else if !d.wirelessRouteMatches(device.ConnectionID, "") {
			devices[i] = Device{}
		}
	}
	scan, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	jobs := make(chan int)
	var workers sync.WaitGroup
	metadata := make([]deviceMetadata, len(devices))
	inspect := func(i int) {
		key := metadataKey{devices[i].ConnectionID, devices[i].TransportID}
		devices[i], metadata[i] = d.inspectRoute(scan, devices[i], d.metadata[key])
	}
	for range min(inventoryWorkers, len(probes)) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for i := range jobs {
				inspect(i)
			}
		}()
	}
	started := 0
	for started < len(probes) && scan.Err() == nil {
		select {
		case jobs <- probes[(d.nextTransport+started)%len(probes)]:
			started++
		case <-scan.Done():
		}
	}
	close(jobs)
	workers.Wait()
	// Preserve only an unconfirmed hint for a listed transport that had to wait.
	for n := started; n < len(probes); n++ {
		inspect(probes[(d.nextTransport+n)%len(probes)])
	}
	if len(probes) > inventoryWorkers {
		// Every listed phone gets a turn in the first group, including those
		// whose previous serial or metadata read started late and timed out.
		d.nextTransport = (d.nextTransport + inventoryWorkers) % len(probes)
	}
	current := make(map[metadataKey]deviceMetadata)
	verified := make([]Device, 0, len(devices))
	for i, device := range devices {
		if device.ID == "" {
			continue
		}
		if metadata[i].hardware != "" {
			current[metadataKey{device.ConnectionID, device.TransportID}] = metadata[i]
		}
		verified = append(verified, device)
	}
	d.metadata = current
	if ctx.Err() == nil && d.options.ReconnectStatePath != "" {
		d.observeWireless(ctx, verified, routes)
	}
	return d.uniqueDevices(verified), ctx.Err()
}

func (d *Driver) Bind(ctx context.Context, connectionID, hardwareHash string) (*Session, error) {
	if !hashPattern.MatchString(hardwareHash) || !d.wirelessRouteMatches(connectionID, hardwareHash) {
		return nil, ErrIdentity
	}
	devices, err := d.routes(ctx)
	if err != nil {
		return nil, err
	}
	var transport string
	for _, device := range devices {
		if device.ConnectionID == connectionID && device.Connection == "connected" && device.TransportID != "" {
			if transport != "" {
				return nil, ErrIdentity
			}
			transport = device.TransportID
		}
	}
	if transport == "" {
		return nil, ErrIdentity
	}
	session := &Session{driver: d, connectionID: connectionID, transportID: transport, hardwareHash: hardwareHash}
	if err := session.Verify(ctx); err != nil {
		return nil, err
	}
	return session, nil
}

func (s *Session) command(ctx context.Context, limit int, timeout time.Duration, args ...string) ([]byte, error) {
	return s.driver.run(ctx, limit, timeout, s.driver.options.ADBPath, append([]string{"-t", s.transportID}, args...)...)
}

func (s *Session) Verify(ctx context.Context) error {
	hardware := s.driver.probe(ctx, s)
	if err := ctx.Err(); err != nil {
		return err
	}
	if hardware == "" || hardware != s.hardwareHash {
		return ErrIdentity
	}
	return nil
}

func (s *Session) HardwareHash() string { return s.hardwareHash }
func (s *Session) ConnectionID() string { return s.connectionID }
func (s *Session) TransportID() string  { return s.transportID }
