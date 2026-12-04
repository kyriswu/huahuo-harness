package ios

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

var errWindowRoute = errors.New("无法核实这台 iPhone 已配对的活动隧道。请确认手机与 Mac 的连接后重试。")

// ResolveSessionDevice obtains a live USB route for ordinary WDA startup,
// session creation and resume. A configured endpoint remains an explicit choice.
func (d Driver) ResolveSessionDevice(ctx context.Context, device Device) (Device, error) {
	return d.resolveSessionDevice(ctx, device, runCoreDevice)
}

func (d Driver) resolveSessionDevice(ctx context.Context, device Device, run runCommand) (Device, error) {
	if !device.prepareViaUSB {
		return device, nil
	}
	if !isConnectedDevice(device) {
		return Device{}, ErrEndpointUnavailable
	}
	if _, err := d.endpoint(device); !errors.Is(err, ErrEndpointUnavailable) {
		return device, err
	}
	bound, err := windowCheckRoute(ctx, device.UDID, "wired", run)
	if err != nil {
		return Device{}, err
	}
	device.WDAEndpoint = bound.WDAEndpoint
	device.prepareViaUSB = false
	return device, nil
}

func WindowCheckRoute(ctx context.Context, udid, requested string) (Device, error) {
	if legacyTool() != "" {
		device, err := legacyWindowRoute(ctx, udid, requested)
		if err == nil {
			return device, nil
		}
		if !errors.Is(err, errNotLegacyIOS) {
			// Modern devices still use their attested CoreDevice route. A failed
			// legacy lookup must never authorize an arbitrary WDA endpoint.
			if modern, modernErr := windowCheckRoute(ctx, udid, requested, runCoreDevice); modernErr == nil {
				return modern, nil
			}
			return Device{}, err
		}
	}
	return windowCheckRoute(ctx, udid, requested, runCoreDevice)
}

func windowCheckRoute(ctx context.Context, udid, requested string, run runCommand) (Device, error) {
	if !ValidPhysicalUDID(udid) {
		return Device{}, errWindowRoute
	}
	bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	raw, err := coreDeviceJSON(bounded, run, "device", "info", "details", "--device", udid)
	if err != nil {
		return Device{}, errWindowRoute
	}
	var response struct {
		Info   struct{ Outcome string }
		Result coreDevice
	}
	if json.Unmarshal(raw, &response) != nil || response.Info.Outcome != "success" {
		return Device{}, errWindowRoute
	}
	item := response.Result
	seenID := false
	for _, h := range []*coreHardware{item.HardwareProperties, item.Properties.Hardware} {
		if h == nil {
			continue
		}
		if !strings.EqualFold(h.UDID, udid) || h.Reality == "simulated" {
			return Device{}, errWindowRoute
		}
		seenID = true
	}
	if !seenID {
		return Device{}, errWindowRoute
	}
	// Some Xcode versions include both detail layouts. Reject conflicting
	// observations rather than combining identity/transport from different rows.
	var device Device
	for _, c := range []coreConnection{item.ConnectionProperties, item.Properties.Connection} {
		if c == (coreConnection{}) {
			continue
		}
		var transport string
		switch c.TransportType {
		case "wired":
			transport = "wired"
		case "localNetwork":
			transport = "wifi"
		default:
			return Device{}, errWindowRoute
		}
		endpoint := tunnelEndpoint(first(c.TunnelIPAddressString, c.TunnelIPAddress))
		if c.PairingState != "paired" || first(c.TunnelState, c.State) != "connected" || endpoint == "" {
			return Device{}, errWindowRoute
		}
		if device.WDAEndpoint != "" && (device.WDAEndpoint != endpoint || device.windowTransport != transport) {
			return Device{}, errWindowRoute
		}
		device = Device{UDID: udid, HardwareHash: HardwareHash(udid), Connection: Connected, WDAEndpoint: endpoint, windowTransport: transport}
	}
	if device.WDAEndpoint == "" {
		return Device{}, errWindowRoute
	}
	switch requested {
	case "current":
	case "wired":
		if device.windowTransport != requested {
			return Device{}, errors.New("CoreDevice 当前选择无线连接。请确认 USB 数据线与信任状态，再重试有线读窗。")
		}
	case "wifi":
		if device.windowTransport != requested {
			return Device{}, errors.New("CoreDevice 当前选择有线连接。请拔线，连回同一 Wi-Fi 后重试无线读窗。")
		}
	default:
		return Device{}, errWindowRoute
	}
	return device, nil
}

func (s *Session) ConfirmWindowTransport(ctx context.Context) (string, error) {
	return s.confirmWindowTransport(ctx, runCoreDevice)
}

func (s *Session) confirmWindowTransport(ctx context.Context, run runCommand) (string, error) {
	before := s.windowRoute
	if before == nil || before.WDAEndpoint != s.base || s.ID == "" {
		return "", errWindowRoute
	}
	if legacyVersion(before.OSVersion) {
		after, err := legacyWindowRoute(ctx, before.UDID, before.windowTransport)
		if err != nil {
			return "", err
		}
		if after.DebugTransport != before.DebugTransport {
			return "", errWindowRoute
		}
		return after.windowTransport, nil
	}
	after, err := windowCheckRoute(ctx, before.UDID, before.windowTransport, run)
	if err != nil {
		return "", err
	}
	if after.WDAEndpoint != before.WDAEndpoint {
		return "", errors.New("读取窗口期间 iPhone 隧道地址发生变化，请重新验证连接。")
	}
	return after.windowTransport, nil
}
