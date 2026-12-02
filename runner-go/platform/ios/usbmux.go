package ios

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"
)

// ListDevices only reads the local muxer's inventory. No pairing records are
// requested, and no connection is opened to any device listed in the reply.
func discoverPairedWiFi(ctx context.Context) ([]Device, error) {
	data, err := readMuxInventory(ctx)
	if err != nil {
		return nil, err
	}
	return muxInventory(data)
}

func readMuxInventory(ctx context.Context) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/usbmuxd")
	if err != nil {
		return nil, errors.New("cannot reach the macOS iPhone inventory service")
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	data, err := listMux(conn)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return data, err
}

const muxListRequest = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>MessageType</key><string>ListDevices</string><key>ProgName</key><string>HuahuoRunner</string><key>ClientVersionString</key><string>HuahuoRunner</string><key>kLibUSBMuxVersion</key><integer>3</integer></dict></plist>`

func listMux(conn io.ReadWriter) ([]byte, error) {
	// usbmux v1 XML message: length including header, protocol, message, tag.
	request := [4]uint32{uint32(16 + len(muxListRequest)), 1, 8, 1}
	if err := binary.Write(conn, binary.LittleEndian, request); err != nil {
		return nil, err
	}
	if _, err := io.WriteString(conn, muxListRequest); err != nil {
		return nil, err
	}
	var header [4]uint32
	if err := binary.Read(conn, binary.LittleEndian, &header); err != nil {
		return nil, errors.New("could not read the iPhone inventory header")
	}
	if header[0] <= 16 || header[0] > 512<<10 || header[1] != 1 || header[2] != 8 || header[3] != request[3] {
		return nil, errors.New("unexpected iPhone inventory header")
	}
	data := make([]byte, header[0]-16)
	if _, err := io.ReadFull(conn, data); err != nil {
		return nil, errors.New("incomplete iPhone inventory reply")
	}
	return data, nil
}

// Apple's usbmuxd uses XML property lists on this interface. Read only the
// known keys and types. Diagnostic errors never include plist contents.
type plistValue struct {
	XMLName xml.Name
	Text    string       `xml:",chardata"`
	Items   []plistValue `xml:",any"`
}

func (v plistValue) fields() map[string]plistValue {
	if v.XMLName.Local != "dict" || len(v.Items)%2 != 0 {
		return nil
	}
	fields := make(map[string]plistValue, len(v.Items)/2)
	for i := 0; i < len(v.Items); i += 2 {
		k := v.Items[i]
		if k.XMLName.Local != "key" || len(k.Items) != 0 {
			return nil
		}
		if _, duplicate := fields[k.Text]; duplicate {
			return nil
		}
		fields[k.Text] = v.Items[i+1]
	}
	return fields
}

func (v plistValue) scalar(kind string) string {
	if v.XMLName.Local != kind || len(v.Items) != 0 {
		return ""
	}
	return strings.TrimSpace(v.Text)
}

func plistDictionary(raw []byte) map[string]plistValue {
	var root plistValue
	decoder := xml.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(&root); err != nil || root.XMLName.Local != "plist" || len(root.Items) != 1 ||
		len(bytes.TrimSpace(raw[decoder.InputOffset():])) != 0 {
		return nil
	}
	return root.Items[0].fields()
}

func muxRows(data []byte) ([]plistValue, error) {
	fields := plistDictionary(data)
	rows := fields["DeviceList"]
	if rows.XMLName.Local != "array" {
		return nil, errors.New("macOS did not return an iPhone device list")
	}
	return rows.Items, nil
}

func muxInventory(data []byte) ([]Device, error) {
	rows, err := muxRows(data)
	if err != nil {
		return nil, err
	}
	return muxWiFiDevices(rows), nil
}

func muxWiFiDevices(rows []plistValue) []Device {
	// Multiple transports can produce duplicate rows. A conflicting address
	// must never be used as evidence that a WDA session belongs to a device.
	byID := map[string]Device{}
	owners := map[netip.Addr]string{}
	for _, row := range rows {
		props := row.fields()["Properties"].fields()
		if props["ConnectionType"].scalar("string") != "Network" {
			continue
		}
		udid := muxUDID(props["SerialNumber"].scalar("string"))
		if udid == "" {
			continue
		}
		addr := muxNetworkAddress(props["NetworkAddress"].scalar("data"), props["InterfaceIndex"].scalar("integer"))
		if !addr.IsValid() {
			continue
		}
		id := strings.ToLower(udid)
		if old, ok := owners[addr]; ok && old != id {
			owners[addr] = ""
		} else {
			owners[addr] = id
		}
		old, exists := byID[id]
		if !exists {
			byID[id] = Device{UDID: udid, HardwareHash: HardwareHash(udid), Connection: Connected, DebugTransport: "wireless", pairedAddress: addr}
		} else if old.pairedAddress != addr {
			byID[id] = Device{}
		}
	}
	devices := make([]Device, 0, len(byID))
	for id, d := range byID {
		if owners[d.pairedAddress] == id {
			devices = append(devices, d)
		}
	}
	slices.SortFunc(devices, func(a, b Device) int { return strings.Compare(a.UDID, b.UDID) })
	return devices
}

func muxUDID(raw string) string {
	if len(raw) == 24 { // Some muxers return a modern UDID without the dash.
		raw = raw[:8] + "-" + raw[8:]
	}
	digits := strings.ToLower(strings.ReplaceAll(raw, "-", ""))
	if !physicalUDID.MatchString(raw) || strings.Trim(digits, "f") == "" || strings.Trim(digits, "0") == "" {
		return ""
	}
	return raw
}

func muxNetworkAddress(encoded, interfaceIndex string) netip.Addr {
	raw, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(encoded), ""))
	if err != nil || len(raw) < 2 || len(raw) > 128 || int(raw[0]) > len(raw) {
		return netip.Addr{}
	}
	// NetworkAddress is a BSD sockaddr_in / sockaddr_in6, often padded to
	// sockaddr_storage. Apple reports the IPv6 scope in native byte order.
	var addr netip.Addr
	switch {
	case raw[0] == 16 && raw[1] == 2:
		addr = netip.AddrFrom4([4]byte(raw[4:8]))
	case raw[0] == 28 && raw[1] == 30:
		addr = netip.AddrFrom16([16]byte(raw[8:24]))
		if addr.IsLinkLocalUnicast() {
			scope := binary.LittleEndian.Uint32(raw[24:28])
			if interfaceIndex != "" {
				idx, err := strconv.ParseUint(interfaceIndex, 10, 32)
				if err != nil || (scope != 0 && idx != 0 && scope != uint32(idx)) {
					return netip.Addr{}
				}
				if scope == 0 {
					scope = uint32(idx)
				}
			}
			if scope == 0 {
				return netip.Addr{}
			}
			iface, err := net.InterfaceByIndex(int(scope))
			if err != nil {
				return netip.Addr{}
			}
			return addr.WithZone(iface.Name)
		}
	}
	if !addr.IsPrivate() || addr.Is4In6() {
		return netip.Addr{}
	}
	return addr
}
