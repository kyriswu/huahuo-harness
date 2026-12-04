package ios

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	Connected    = "connected"
	Unauthorized = "unauthorized"
	Offline      = "offline"
	wdaPort      = "8100"
)

// Device is identified by Apple's physical UDID. WDAEndpoint is a candidate
// transport reported by CoreDevice and still requires a successful WDA probe.
type Device struct {
	UDID             string
	HardwareHash     string
	Name             string
	Model            string
	OSVersion        string
	Connection       string
	DebugTransport   string
	WDAEndpoint      string
	WDAOptions       WDALaunchOptions // Node-local settings resolved for this verified UDID.
	pairedAddress    netip.Addr       // From the system Wi-Fi pairing inventory.
	prepareViaUSB    bool             // CoreDevice selected a paired wired device in inventory.
	windowTransport  string           // Set only by a live device-specific CoreDevice read.
	coldTunnel       bool
	canRequestTunnel bool
}

var physicalProduct = regexp.MustCompile(`^i(?:Phone|Pad)[0-9]`)
var physicalUDID = regexp.MustCompile(`^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{8}-[0-9a-fA-F]{16})$`)

func ValidPhysicalUDID(udid string) bool { return physicalUDID.MatchString(udid) }

func HardwareHash(udid string) string {
	sum := sha256.Sum256([]byte("ios:" + strings.ToLower(udid)))
	return hex.EncodeToString(sum[:])
}

func isConnectedDevice(device Device) bool {
	return device.Connection == Connected && physicalUDID.MatchString(device.UDID) &&
		device.HardwareHash == HardwareHash(device.UDID)
}

type coreDevice struct {
	Properties struct {
		Hardware   *coreHardware
		Connection coreConnection
		State      struct{ Name, BootState string }
		Software   struct{ OSVersionNumber json.RawMessage }
	}
	HardwareProperties   *coreHardware
	ConnectionProperties coreConnection
	DeviceProperties     struct {
		Name            string
		OSVersionNumber string
	}
}

type coreHardware struct {
	Platform      string
	Reality       string
	ProductType   string
	MarketingName string
	UDID          string
}

type coreConnection struct {
	State                 string
	TunnelState           string
	PairingState          string
	TransportType         string
	TunnelIPAddressString string
	TunnelIPAddress       string
}

// ParseCoreDeviceDevices handles the current and legacy devicectl JSON layouts.
func ParseCoreDeviceDevices(output []byte) ([]Device, error) {
	devices, err := parseCoreDeviceDevices(output)
	discardSharedTunnels(devices)
	return devices, err
}

func (d coreDevice) conflictingUDIDs() bool {
	current, legacy := d.Properties.Hardware, d.HardwareProperties
	return current != nil && legacy != nil && current.UDID != "" && legacy.UDID != "" && !strings.EqualFold(current.UDID, legacy.UDID)
}

// Two distinct physical devices cannot both own the same WDA TCP endpoint.
// Retain their inventory identity but withhold the ambiguous automatic route.
func discardSharedTunnels(devices []Device) {
	owners := make(map[string]string, len(devices))
	for _, d := range devices {
		if d.WDAEndpoint == "" {
			continue
		}
		if other, seen := owners[d.WDAEndpoint]; seen && other != d.HardwareHash {
			owners[d.WDAEndpoint] = ""
		} else {
			owners[d.WDAEndpoint] = d.HardwareHash
		}
	}
	for i, d := range devices {
		if d.WDAEndpoint != "" && owners[d.WDAEndpoint] == "" {
			devices[i].WDAEndpoint = ""
		}
	}
}

func parseCoreDeviceDevices(output []byte) ([]Device, error) {
	var decoded struct {
		Info   struct{ Outcome string }
		Result struct{ Devices []coreDevice }
	}
	if err := json.Unmarshal(output, &decoded); err != nil {
		return nil, errors.New("cannot decode CoreDevice inventory")
	}
	if decoded.Info.Outcome != "success" || decoded.Result.Devices == nil {
		return nil, errors.New("unexpected CoreDevice inventory")
	}
	devices := make([]Device, 0, len(decoded.Result.Devices))
	for _, item := range decoded.Result.Devices {
		if item.conflictingUDIDs() {
			continue
		}
		hardware, legacy := item.Properties.Hardware, item.HardwareProperties
		if hardware == nil && legacy == nil {
			return nil, errors.New("CoreDevice inventory is missing hardware properties")
		}
		if hardware == nil {
			hardware = &coreHardware{}
		}
		if legacy == nil {
			legacy = &coreHardware{}
		}
		platform := strings.ToLower(first(hardware.Platform, legacy.Platform))
		reality := first(hardware.Reality, legacy.Reality)
		product := first(hardware.ProductType, legacy.ProductType)
		transport := first(item.Properties.Connection.TransportType, item.ConnectionProperties.TransportType)
		if reality == "simulated" || transport == "sameMachine" || (platform != "ios" && platform != "ipados") ||
			(reality != "physical" && !physicalProduct.MatchString(product)) {
			continue
		}
		udid := first(hardware.UDID, legacy.UDID)
		if !physicalUDID.MatchString(udid) {
			continue
		}
		current := item.Properties.Connection
		previous := item.ConnectionProperties
		state := first(current.State, previous.TunnelState)
		paired := first(current.PairingState, previous.PairingState) == "paired"
		connection := Offline
		if state == "connected" || state == "available" || (transport == "wired" && state == "disconnected") {
			connection = Unauthorized
			if paired {
				connection = Connected
			}
		}
		device := Device{
			UDID:         udid,
			HardwareHash: HardwareHash(udid),
			Name:         first(item.Properties.State.Name, item.DeviceProperties.Name),
			Model:        first(hardware.MarketingName, legacy.MarketingName, product, "Unknown iOS device"),
			OSVersion:    first(coreOSVersion(item.Properties.Software.OSVersionNumber), item.DeviceProperties.OSVersionNumber),
			Connection:   connection,
		}
		switch transport {
		case "wired":
			device.DebugTransport = "usb"
		case "localNetwork":
			device.DebugTransport = "wireless"
		}
		device.prepareViaUSB = transport == "wired" && paired
		device.WDAEndpoint = coreDeviceWDAEndpoint(current, previous)
		device.canRequestTunnel = transport == "localNetwork" && paired && device.WDAEndpoint == ""
		device.coldTunnel = transport == "localNetwork" && paired && device.WDAEndpoint == "" &&
			item.Properties.State.BootState == "booted" && (state == "disconnected" || state == "available")
		devices = append(devices, device)
	}
	return devices, nil
}

func first(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func coreOSVersion(value json.RawMessage) string {
	var plain string
	if json.Unmarshal(value, &plain) == nil {
		return plain
	}
	var wrapped struct{ StringValue string }
	_ = json.Unmarshal(value, &wrapped)
	return wrapped.StringValue
}

type runCommand func(ctx context.Context, name string, args ...string) error

func Discover(ctx context.Context) ([]Device, error) {
	if !CoreDeviceAvailable(ctx) && LegacyToolAvailable() {
		return withLegacyDevices(ctx, nil, nil)
	}
	devices, err := discover(ctx, runCoreDevice)
	return withLegacyDevices(ctx, devices, err)
}

func discover(ctx context.Context, run runCommand) ([]Device, error) {
	return discoverWithPolicy(ctx, run, nil, nil, 0, false)
}

func discoverWithPolicy(ctx context.Context, run runCommand, hold, requested []string, turn uint64, wait bool) ([]Device, error) {
	output, err := coreDeviceJSON(ctx, run, "list", "devices")
	if err != nil {
		return nil, err
	}
	devices, err := parseCoreDeviceDevices(output)
	if err != nil {
		return nil, err
	}
	// The inventory can report a booted paired iPhone with an idle tunnel.
	// A read-only detail request asks CoreDevice to establish that tunnel.
	probeCtx, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	var probes sync.WaitGroup
	var priority, ordinary []int
	for i := range devices {
		index := (int(turn%uint64(len(devices))) + i) % len(devices)
		d := devices[index]
		if wait || slices.Contains(hold, d.HardwareHash) {
			continue
		}
		if d.canRequestTunnel && slices.Contains(requested, d.HardwareHash) {
			priority = append(priority, index)
		} else if d.coldTunnel {
			ordinary = append(ordinary, index)
		}
	}
	targets := append(priority, ordinary...)
	for _, index := range targets[:min(4, len(targets))] {
		probes.Add(1)
		go func() {
			defer probes.Done()
			warmCoreDeviceTunnel(probeCtx, run, &devices[index])
		}()
	}
	probes.Wait()
	discardSharedTunnels(devices)
	return devices, ctx.Err()
}

func coreDeviceWDAEndpoint(current, previous coreConnection) string {
	if first(current.TransportType, previous.TransportType) != "localNetwork" ||
		first(current.State, previous.TunnelState) != "connected" ||
		first(current.PairingState, previous.PairingState) != "paired" {
		return ""
	}
	address := first(current.TunnelIPAddressString, current.TunnelIPAddress, previous.TunnelIPAddressString, previous.TunnelIPAddress)
	return tunnelEndpoint(address)
}

func tunnelEndpoint(address string) string {
	ip, err := netip.ParseAddr(address)
	if err != nil || !ip.Is6() || ip.Zone() != "" || !strings.HasPrefix(ip.String(), "fd") {
		return ""
	}
	return "http://" + net.JoinHostPort(ip.String(), wdaPort)
}

func warmCoreDeviceTunnel(ctx context.Context, run runCommand, device *Device) {
	output, err := coreDeviceJSON(ctx, run, "device", "info", "details", "--device", device.UDID)
	if err != nil {
		return
	}
	var report struct {
		Info   struct{ Outcome string }
		Result coreDevice
	}
	if json.Unmarshal(output, &report) != nil || report.Info.Outcome != "success" || report.Result.conflictingUDIDs() {
		return
	}
	hardware := report.Result.Properties.Hardware
	if hardware == nil {
		hardware = report.Result.HardwareProperties
	}
	if hardware == nil || hardware.Reality == "simulated" || !strings.EqualFold(hardware.UDID, device.UDID) {
		return
	}
	if endpoint := coreDeviceWDAEndpoint(report.Result.Properties.Connection, report.Result.ConnectionProperties); endpoint != "" {
		device.Connection, device.WDAEndpoint, device.coldTunnel = Connected, endpoint, false
	}
}

func runCoreDevice(ctx context.Context, name string, args ...string) error {
	return exec.CommandContext(ctx, name, args...).Run()
}

func coreDeviceJSON(ctx context.Context, run runCommand, args ...string) ([]byte, error) {
	temp, err := os.MkdirTemp("", "huahuo-ios-")
	if err != nil {
		return nil, fmt.Errorf("create CoreDevice inventory directory: %w", err)
	}
	defer os.RemoveAll(temp)
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	path := filepath.Join(temp, "result.json")
	command := append([]string{"devicectl"}, args...)
	command = append(command, "--quiet", "--timeout", "8", "--json-output", path)
	commandErr := run(ctx, "xcrun", command...)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	output, readErr := readCoreDeviceResult(path)
	if commandErr != nil {
		// A failing command can still write structured CoreDevice diagnostics.
		return output, fmt.Errorf("read CoreDevice inventory: %w", commandErr)
	}
	return output, readErr
}

func readCoreDeviceResult(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("read CoreDevice inventory: %w", err)
	}
	defer file.Close()
	const limit = 2 << 20
	output, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || len(output) > limit {
		return nil, errors.New("CoreDevice inventory is unreadable or too large")
	}
	return output, nil
}
