package ios

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type legacyMuxDevice struct {
	id   uint32
	kind string
}

func legacyMuxDeviceFromList(raw []byte, udid, requested string) (legacyMuxDevice, error) {
	if muxUDID(udid) == "" {
		return legacyMuxDevice{}, errWindowRoute
	}
	rows, err := muxRows(raw)
	if err != nil {
		return legacyMuxDevice{}, err
	}
	found := map[string]legacyMuxDevice{}
	owners := map[uint32]string{}
	for _, row := range rows {
		fields := row.fields()
		id, err := strconv.ParseUint(fields["DeviceID"].scalar("integer"), 10, 32)
		if err != nil || id == 0 {
			return legacyMuxDevice{}, errWindowRoute
		}
		owner := strings.ToLower(muxUDID(fields["Properties"].fields()["SerialNumber"].scalar("string")))
		if previous, ok := owners[uint32(id)]; ok && previous != owner {
			return legacyMuxDevice{}, errWindowRoute
		}
		owners[uint32(id)] = owner
	}
	for _, row := range rows {
		fields := row.fields()
		props := fields["Properties"].fields()
		if !strings.EqualFold(muxUDID(props["SerialNumber"].scalar("string")), udid) {
			continue
		}
		kind := props["ConnectionType"].scalar("string")
		if kind != "USB" && kind != "Network" {
			continue
		}
		id, err := strconv.ParseUint(fields["DeviceID"].scalar("integer"), 10, 32)
		if err != nil || id == 0 {
			return legacyMuxDevice{}, errWindowRoute
		}
		if previous, ok := found[kind]; ok && previous.id != uint32(id) {
			return legacyMuxDevice{}, errWindowRoute
		}
		transport := "usb"
		if kind == "Network" {
			transport = "wireless"
		}
		found[kind] = legacyMuxDevice{uint32(id), transport}
	}
	for _, kind := range []string{"USB", "Network"} {
		d, ok := found[kind]
		if !ok {
			continue
		}
		if requested == "current" || requested == "wired" && kind == "USB" || requested == "wifi" && kind == "Network" {
			return d, nil
		}
	}
	return legacyMuxDevice{}, errWindowRoute
}

func legacyMuxRoute(ctx context.Context, udid, requested string) (legacyMuxDevice, error) {
	raw, err := readMuxInventory(ctx)
	if err != nil {
		return legacyMuxDevice{}, err
	}
	return legacyMuxDeviceFromList(raw, udid, requested)
}

func connectLegacyMux(conn io.ReadWriter, deviceID uint32) error {
	// usbmuxd expects the TCP port in network byte order inside the plist.
	const networkPort8100 = 42015
	body := fmt.Sprintf(`<?xml version="1.0"?><plist version="1.0"><dict><key>MessageType</key><string>Connect</string><key>ClientVersionString</key><string>HuahuoRunner</string><key>ProgName</key><string>HuahuoRunner</string><key>kLibUSBMuxVersion</key><integer>3</integer><key>DeviceID</key><integer>%d</integer><key>PortNumber</key><integer>%d</integer></dict></plist>`, deviceID, networkPort8100)
	header := [4]uint32{uint32(16 + len(body)), 1, 8, 1}
	if err := binary.Write(conn, binary.LittleEndian, header); err != nil {
		return err
	}
	if _, err := io.WriteString(conn, body); err != nil {
		return err
	}
	if err := binary.Read(conn, binary.LittleEndian, &header); err != nil {
		return err
	}
	if header[0] <= 16 || header[0] > 32<<10 || header[1] != 1 || header[2] != 8 || header[3] != 1 {
		return errors.New("invalid iPhone mux connection reply")
	}
	raw := make([]byte, header[0]-16)
	if _, err := io.ReadFull(conn, raw); err != nil {
		return err
	}
	fields := plistDictionary(raw)
	if fields["MessageType"].scalar("string") != "Result" || fields["Number"].scalar("integer") != "0" {
		return ErrEndpointUnavailable
	}
	return nil
}

func legacyHTTPTransport(device Device) *http.Transport {
	transport := wdaHTTPTransport.Clone()
	transport.DisableKeepAlives = true // Re-read UDID/DeviceID binding for every request.
	transport.DialContext = func(ctx context.Context, _, address string) (net.Conn, error) {
		if address != "127.0.0.1:8100" {
			return nil, ErrEndpointUnavailable
		}
		requested := "current"
		if device.windowTransport != "" {
			requested = device.windowTransport
		}
		route, err := legacyMuxRoute(ctx, device.UDID, requested)
		if err != nil {
			return nil, err
		}
		conn, err := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", "/var/run/usbmuxd")
		if err != nil {
			return nil, err
		}
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
		err = connectLegacyMux(conn, route.id)
		stop()
		if err != nil || ctx.Err() != nil {
			conn.Close()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		_ = conn.SetDeadline(time.Time{})
		return conn, nil
	}
	return transport
}
