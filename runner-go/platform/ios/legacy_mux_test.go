package ios

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"strconv"
	"strings"
	"testing"
)

func legacyMuxFixtureRow(udid, kind, id string) string {
	return `<dict><key>DeviceID</key><integer>` + id + `</integer><key>Properties</key><dict>` +
		`<key>SerialNumber</key><string>` + udid + `</string>` +
		`<key>ConnectionType</key><string>` + kind + `</string></dict></dict>`
}

func TestLegacyMuxSelectsExactPhoneAndRequestedTransport(t *testing.T) {
	const other = "00008020-001A2C881108003E"
	wireless := legacyMuxFixtureRow(legacyFixtureUDID, "Network", "17")
	usb := legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19")
	raw := []byte(muxTestPlist(legacyMuxFixtureRow(other, "USB", "3"), wireless, usb,
		legacyMuxFixtureRow(other, "Network", "8"), usb))
	for _, test := range []struct {
		request, kind string
		id            uint32
	}{
		{"current", "usb", 19}, {"wired", "usb", 19}, {"wifi", "wireless", 17},
	} {
		t.Run(test.request, func(t *testing.T) {
			route, err := legacyMuxDeviceFromList(raw, strings.ToLower(legacyFixtureUDID), test.request)
			if err != nil || route.id != test.id || route.kind != test.kind {
				t.Fatalf("two phones sharing WDA port 8100 must stay bound to their UDID: %+v, %v", route, err)
			}
		})
	}
	for _, test := range []struct{ request, row string }{{"wired", wireless}, {"wifi", usb}, {"invalid", usb}, {"", usb}} {
		route, err := legacyMuxDeviceFromList([]byte(muxTestPlist(test.row)), legacyFixtureUDID, test.request)
		if err == nil || route.id != 0 {
			t.Fatalf("%s must not silently change connection type: %+v, %v", test.request, route, err)
		}
	}
	if route, err := legacyMuxDeviceFromList([]byte(muxTestPlist(wireless)), legacyFixtureUDID, "current"); err != nil || route.id != 17 || route.kind != "wireless" {
		t.Fatalf("current can use the target's sole network attachment: %+v, %v", route, err)
	}
}

func TestLegacyMuxRejectsAmbiguousDeviceIDs(t *testing.T) {
	const other = "00008020-001A2C881108003E"
	for _, rows := range [][]string{
		{legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19"), legacyMuxFixtureRow(legacyFixtureUDID, "USB", "20")},
		{legacyMuxFixtureRow(legacyFixtureUDID, "Network", "19"), legacyMuxFixtureRow(legacyFixtureUDID, "Network", "20")},
		{legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19"), legacyMuxFixtureRow(other, "USB", "19")},
		{legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19"), legacyMuxFixtureRow(other, "USB", "019")},
	} {
		route, err := legacyMuxDeviceFromList([]byte(muxTestPlist(rows...)), legacyFixtureUDID, "current")
		if err == nil || route.id != 0 {
			t.Fatalf("an ambiguous DeviceID must never choose a WDA socket: %+v, %v", route, err)
		}
	}
}

func TestLegacyMuxRejectsMissingInvalidAndUnknownIdentities(t *testing.T) {
	for _, id := range []string{"", "0", "-1", "4294967296", "1.5", "private-fixture"} {
		route, err := legacyMuxDeviceFromList([]byte(muxTestPlist(legacyMuxFixtureRow(legacyFixtureUDID, "USB", id))), legacyFixtureUDID, "current")
		if err == nil || route.id != 0 {
			t.Fatalf("invalid DeviceID %q became routable: %+v, %v", id, route, err)
		}
	}
	withoutID := strings.Replace(legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19"), `<key>DeviceID</key><integer>19</integer>`, "", 1)
	wrongType := strings.Replace(legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19"), `<integer>19</integer>`, `<string>19</string>`, 1)
	for _, row := range []string{withoutID, wrongType, legacyMuxFixtureRow(legacyFixtureUDID, "Unknown", "19")} {
		if route, err := legacyMuxDeviceFromList([]byte(muxTestPlist(row)), legacyFixtureUDID, "current"); err == nil || route.id != 0 {
			t.Fatalf("unverifiable mux attachment became routable: %+v, %v", route, err)
		}
	}
	raw := []byte(muxTestPlist(legacyMuxFixtureRow(legacyFixtureUDID, "USB", "19")))
	for _, udid := range []string{"", "simulator-id", "00000000-0000000000000000", "00008020-001A2C881108003E"} {
		if route, err := legacyMuxDeviceFromList(raw, udid, "current"); err == nil || route.id != 0 {
			t.Fatalf("missing/invalid target identity %q became routable: %+v, %v", udid, route, err)
		}
	}
}

func TestLegacyMuxConnectUsesExactDeviceIDAndNetworkPort(t *testing.T) {
	ack := `<?xml version="1.0"?><plist version="1.0"><dict><key>MessageType</key><string>Result</string><key>Number</key><integer>0</integer></dict></plist>`
	var reply, request bytes.Buffer
	if err := binary.Write(&reply, binary.LittleEndian, [4]uint32{uint32(16 + len(ack)), 1, 8, 1}); err != nil {
		t.Fatal(err)
	}
	reply.WriteString(ack)
	stream := struct {
		io.Reader
		io.Writer
	}{&reply, &request}
	if err := connectLegacyMux(stream, 19); err != nil {
		t.Fatal(err)
	}
	var header [4]uint32
	if err := binary.Read(&request, binary.LittleEndian, &header); err != nil {
		t.Fatal(err)
	}
	if header != [4]uint32{uint32(16 + request.Len()), 1, 8, 1} {
		t.Fatalf("incorrect usbmux frame header: %v", header)
	}
	fields := plistDictionary(request.Bytes())
	var port [2]byte
	binary.BigEndian.PutUint16(port[:], 8100)
	if fields["MessageType"].scalar("string") != "Connect" || fields["DeviceID"].scalar("integer") != "19" ||
		fields["PortNumber"].scalar("integer") != strconv.Itoa(int(binary.LittleEndian.Uint16(port[:]))) {
		t.Fatalf("Connect must encode exact DeviceID and WDA port in network byte order: %v", fields)
	}
}

func TestLegacyMuxConnectRejectsMalformedAndErrorAcknowledgements(t *testing.T) {
	result := func(number string) string {
		return `<plist><dict><key>MessageType</key><string>Result</string><key>Number</key><integer>` + number + `</integer></dict></plist>`
	}
	success := result("0")
	for i, test := range []struct {
		header [4]uint32
		body   string
	}{
		{[4]uint32{uint32(16 + len(result("3"))), 1, 8, 1}, result("3")},
		{[4]uint32{16, 1, 8, 1}, ""},
		{[4]uint32{32<<10 + 1, 1, 8, 1}, ""},
		{[4]uint32{uint32(16 + len(success)), 0, 8, 1}, success},
		{[4]uint32{uint32(16 + len(success)), 1, 7, 1}, success},
		{[4]uint32{uint32(16 + len(success)), 1, 8, 2}, success},
		{[4]uint32{uint32(16 + len(success)), 1, 8, 1}, "short"},
		{[4]uint32{uint32(16 + len("private-fixture")), 1, 8, 1}, "private-fixture"},
		{[4]uint32{uint32(16 + len(strings.Replace(success, "Result", "Connect", 1))), 1, 8, 1}, strings.Replace(success, "Result", "Connect", 1)},
	} {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			var reply, request bytes.Buffer
			if err := binary.Write(&reply, binary.LittleEndian, test.header); err != nil {
				t.Fatal(err)
			}
			reply.WriteString(test.body)
			stream := struct {
				io.Reader
				io.Writer
			}{&reply, &request}
			if err := connectLegacyMux(stream, 19); err == nil || strings.Contains(err.Error(), "private-fixture") {
				t.Fatalf("invalid/error acknowledgement must fail without exposing payload: %v", err)
			}
		})
	}
}

func TestLegacyHTTPTransportCannotDialArbitraryHosts(t *testing.T) {
	transport := legacyHTTPTransport(Device{UDID: legacyFixtureUDID, HardwareHash: HardwareHash(legacyFixtureUDID), OSVersion: "16.0", Connection: Connected})
	defer transport.CloseIdleConnections()
	if !transport.DisableKeepAlives || transport.Proxy != nil {
		t.Fatal("legacy WDA requests must resolve their own device route and cannot use a host proxy")
	}
	for _, address := range []string{"example.com:80", "127.0.0.1:18100", "localhost:8100", "[::1]:8100", "192.168.1.7:8100", "127.0.0.1:443"} {
		conn, err := transport.DialContext(t.Context(), "tcp", address)
		if conn != nil {
			conn.Close()
			t.Fatalf("opened arbitrary host %s", address)
		}
		if err == nil {
			t.Fatalf("arbitrary host %s was not rejected before any device access", address)
		}
	}
}
