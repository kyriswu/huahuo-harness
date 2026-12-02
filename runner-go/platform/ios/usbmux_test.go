package ios

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
)

func muxTestAddress(ip netip.Addr, scope uint32) string {
	raw := make([]byte, 128)
	if ip.Is4() {
		raw[0], raw[1] = 16, 2
		copy(raw[4:8], ip.AsSlice())
	} else {
		raw[0], raw[1] = 28, 30
		copy(raw[8:24], ip.AsSlice())
		binary.LittleEndian.PutUint32(raw[24:28], scope)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func muxTestRow(serial, transport, address string) string {
	return "<dict><key>MessageType</key><string>Attached</string><key>Properties</key><dict>" +
		"<key>ConnectionType</key><string>" + transport + "</string>" +
		"<key>SerialNumber</key><string>" + serial + "</string>" +
		"<key>NetworkAddress</key><data>" + address + "</data></dict></dict>"
}

func muxTestPlist(entries ...string) string {
	return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>DeviceList</key><array>` + strings.Join(entries, "") + `</array></dict></plist>`
}

func TestMuxInventoryUsesPhysicalNetworkIdentityOnly(t *testing.T) {
	const id = "00008030-000E1CE42210402E"
	const other = "00008030-000E1CE42210402F"
	first := netip.MustParseAddr("192.168.1.7")
	address := muxTestAddress(first, 0)
	a := muxTestRow(strings.ReplaceAll(id, "-", ""), "Network", address)
	b := muxTestRow(other, "Network", muxTestAddress(netip.MustParseAddr("fd01::2"), 0))
	devices, err := muxInventory([]byte(muxTestPlist(
		b, a, muxTestRow(strings.ToLower(id), "Network", address),
		muxTestRow(other, "USB", address), muxTestRow(strings.Repeat("f", 40), "Network", address),
		muxTestRow("123", "Network", address), muxTestRow(strings.Repeat("0", 24), "Network", address),
	)))
	if err != nil || len(devices) != 2 || devices[0].UDID != id || devices[0].pairedAddress != first || !isConnectedDevice(devices[0]) || devices[0].WDAEndpoint != "" || devices[1].pairedAddress != netip.MustParseAddr("fd01::2") {
		t.Fatalf("unexpected device identity/routes: %+v, %v", devices, err)
	}
	for _, rows := range [][]string{
		{a, b, muxTestRow(id, "Network", muxTestAddress(netip.MustParseAddr("192.168.1.8"), 0)), a},
		{a, muxTestRow(other, "Network", address), a},
		{strings.Replace(a, "<key>SerialNumber</key>", "<key>SerialNumber</key><string>"+other+"</string><key>SerialNumber</key>", 1)},
	} {
		devices, err := muxInventory([]byte(muxTestPlist(rows...)))
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range devices {
			if d.UDID == id || d.pairedAddress == first {
				t.Fatal("ambiguous route retained")
			}
		}
	}
}

func TestMuxAddressLimitsAndScope(t *testing.T) {
	for _, untrusted := range []string{"127.0.0.1", "8.8.8.8", "0.0.0.0", "::", "::1", "ff02::1", "2606:4700:4700::1111", "::ffff:192.168.0.1"} {
		if got := muxNetworkAddress(muxTestAddress(netip.MustParseAddr(untrusted), 0), ""); got.IsValid() {
			t.Fatalf("accepted %s", got)
		}
	}
	for _, bad := range [][]byte{nil, {28, 30}, {16, 30, 0}, {2, 2}, {0, 0}, make([]byte, 129)} {
		if got := muxNetworkAddress(base64.StdEncoding.EncodeToString(bad), ""); got.IsValid() {
			t.Fatalf("bad sockaddr produced %s", got)
		}
	}
	ifaces, err := net.Interfaces()
	if err != nil || len(ifaces) == 0 {
		t.Fatal("no test interface available")
	}
	iface := ifaces[0]
	ip := netip.MustParseAddr("fe80::1234")
	for _, fields := range []struct {
		scope int
		index string
	}{
		{iface.Index, ""}, {0, fmt.Sprint(iface.Index)}, {iface.Index, fmt.Sprint(iface.Index)},
	} {
		got := muxNetworkAddress(muxTestAddress(ip, uint32(fields.scope)), fields.index)
		if got != ip.WithZone(iface.Name) {
			t.Fatalf("unexpected scoped IP %s", got)
		}
	}
	if muxNetworkAddress(muxTestAddress(ip, 0), "").IsValid() || muxNetworkAddress(muxTestAddress(ip, uint32(iface.Index)), fmt.Sprint(iface.Index+1)).IsValid() {
		t.Fatal("accepted ambiguous link-local scope")
	}
}

func TestMuxListProtocolAndMalformedReplies(t *testing.T) {
	payload := muxTestPlist()
	const secret = "sensitive-fixture"
	for _, test := range []struct {
		header  [4]uint32
		body    string
		success bool
	}{
		{[4]uint32{uint32(16 + len(payload)), 1, 8, 1}, payload, true},
		{[4]uint32{uint32(16 + len(payload)), 0, 8, 1}, payload, false},
		{[4]uint32{uint32(16 + len(payload)), 1, 7, 1}, payload, false},
		{[4]uint32{uint32(16 + len(payload)), 1, 8, 2}, payload, false},
		{[4]uint32{14, 1, 8, 1}, "", false},
		{[4]uint32{1 << 20, 1, 8, 1}, "", false},
		{[4]uint32{uint32(16 + len(payload)), 1, 8, 1}, secret, false},
		{[4]uint32{uint32(16 + len(secret)), 1, 8, 1}, secret, false},
	} {
		var reply bytes.Buffer
		if err := binary.Write(&reply, binary.LittleEndian, test.header); err != nil {
			t.Fatal(err)
		}
		reply.WriteString(test.body)
		var request bytes.Buffer
		stream := struct {
			io.Reader
			io.Writer
		}{&reply, &request}
		raw, err := listMux(stream)
		if err == nil {
			_, err = muxInventory(raw)
		}
		if (err == nil) != test.success || (err != nil && strings.Contains(err.Error(), secret)) {
			t.Fatalf("unexpected protocol result: %v", err)
		}
		var header [4]uint32
		if err := binary.Read(&request, binary.LittleEndian, &header); err != nil {
			t.Fatal(err)
		}
		if header != [4]uint32{uint32(16 + request.Len()), 1, 8, 1} {
			t.Fatalf("invalid request header %v", header)
		}
		var plist plistValue
		if err := xml.Unmarshal(request.Bytes(), &plist); err != nil {
			t.Fatal(err)
		}
		fields := plist.Items[0].fields()
		if fields["MessageType"].scalar("string") != "ListDevices" || len(fields) != 4 {
			t.Fatal("unexpected mux request")
		}
	}
	for _, invalid := range []string{payload + secret, "<plist><dict><key>DeviceList</key><string>" + secret + "</string></dict></plist>", "<plist>"} {
		_, err := muxInventory([]byte(invalid))
		if err == nil || strings.Contains(err.Error(), secret) {
			t.Fatalf("malformed plist error: %v", err)
		}
	}
}
