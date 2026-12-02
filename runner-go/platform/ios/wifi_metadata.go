package ios

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"regexp"
	"strings"
	"time"
	"unicode"
)

var (
	appleProductType = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,31}[0-9],[0-9]{1,3}$`)
	appleOSVersion   = regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){0,3}$`)
)

// Read display metadata only from the network route reported by local usbmuxd.
// GetValue on an unauthenticated lockdown connection cannot attest the UDID.
func readPairedWiFiMetadata(ctx context.Context, device *Device) {
	if !device.pairedAddress.IsValid() {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", netip.AddrPortFrom(device.pairedAddress, 62078).String())
	if err != nil {
		return
	}
	defer conn.Close()
	readWiFiDisplayValues(ctx, conn, device)
}

func readWiFiDisplayValues(ctx context.Context, conn net.Conn, device *Device) {
	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return
		}
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	var values [3]string
	for i, key := range [...]string{"DeviceName", "ProductType", "ProductVersion"} {
		if ctx.Err() != nil {
			return
		}
		value, err := lockdownDisplayValue(conn, key)
		if err != nil {
			return
		}
		values[i] = strings.TrimSpace(value)
	}
	if ctx.Err() != nil {
		return
	}
	if name := values[0]; name != "" && len(name) <= 256 && strings.IndexFunc(name, unicode.IsControl) < 0 {
		device.Name = name
	}
	if appleProductType.MatchString(values[1]) {
		device.Model = values[1]
	}
	if appleOSVersion.MatchString(values[2]) {
		device.OSVersion = values[2]
	}
}

func lockdownDisplayValue(conn net.Conn, key string) (string, error) {
	// key comes only from the three literal GetValue keys above.
	request := `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>HuahuoRunner</string><key>Request</key><string>GetValue</string><key>Key</key><string>` + key + `</string></dict></plist>`
	frame := make([]byte, 4, 4+len(request))
	binary.BigEndian.PutUint32(frame, uint32(len(request)))
	if _, err := conn.Write(append(frame, request...)); err != nil {
		return "", err
	}
	var size uint32
	if err := binary.Read(conn, binary.BigEndian, &size); err != nil {
		return "", err
	}
	if size == 0 || size > 32<<10 {
		return "", errors.New("unexpected lockdown display response size")
	}
	raw := make([]byte, size)
	if _, err := io.ReadFull(conn, raw); err != nil {
		return "", err
	}
	return decodeDisplayValue(raw, key)
}

func decodeDisplayValue(raw []byte, key string) (string, error) {
	fields := plistDictionary(raw)
	invalid := errors.New("invalid lockdown display response")
	if len(fields) > 8 || fields["Request"].scalar("string") != "GetValue" {
		return "", invalid
	}
	echo, hasKey := fields["Key"]
	if hasKey && echo.scalar("string") != key {
		return "", invalid
	}
	if value, rejected := fields["Error"]; rejected {
		if value.scalar("string") == "" {
			return "", invalid
		}
		return "", nil
	}
	value := fields["Value"]
	if !hasKey || value.XMLName.Local != "string" || len(value.Items) != 0 {
		return "", invalid
	}
	return value.Text, nil
}
