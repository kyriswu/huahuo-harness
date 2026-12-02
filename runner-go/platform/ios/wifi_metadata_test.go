package ios

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

func metadataReply(key, value string) string {
	return `<?xml version="1.0"?><plist version="1.0"><dict><key>Request</key><string>GetValue</string><key>Key</key><string>` + key + `</string><key>Value</key><string>` + value + `</string></dict></plist>`
}

func TestPairedWiFiDisplayValues(t *testing.T) {
	values := []string{metadataReply("DeviceName", "花火 &amp; iPhone"), metadataReply("ProductType", "iPhone12,1"), metadataReply("ProductVersion", "18.3.1")}
	for _, tc := range []struct {
		name                        string
		responses                   []string
		wantName, wantModel, wantOS string
	}{
		{"available", values, "花火 & iPhone", "iPhone12,1", "18.3.1"},
		{"name withheld", []string{`<plist><dict><key>Request</key><string>GetValue</string><key>Error</key><string>GetProhibited</string></dict></plist>`, values[1], values[2]}, "known", "iPhone12,1", "18.3.1"},
		{"incomplete exchange", []string{values[0], "<oops"}, "known", "old", "old"},
		{"other Apple hardware", []string{values[0], metadataReply("ProductType", "AppleTV11,1"), values[2]}, "花火 & iPhone", "AppleTV11,1", "18.3.1"},
		{"unusable display fields", []string{metadataReply("DeviceName", "item&#xA;42"), metadataReply("ProductType", "../../a"), metadataReply("ProductVersion", "not a version")}, "known", "old", "old"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, server := net.Pipe()
			defer client.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			server.SetDeadline(time.Now().Add(time.Second))
			result := make(chan error, 1)
			go func() {
				defer server.Close()
				for i, response := range tc.responses {
					var size uint32
					if err := binary.Read(server, binary.BigEndian, &size); err != nil {
						result <- err
						return
					}
					if size > 2048 {
						result <- fmt.Errorf("unexpected request length %d", size)
						return
					}
					req := make([]byte, size)
					if _, err := io.ReadFull(server, req); err != nil {
						result <- err
						return
					}
					key := []string{"DeviceName", "ProductType", "ProductVersion"}[i]
					if !strings.Contains(string(req), "<key>Request</key><string>GetValue</string>") || !strings.Contains(string(req), "<key>Key</key><string>"+key+"</string>") {
						result <- fmt.Errorf("unexpected request for %s", key)
						return
					}
					if err := binary.Write(server, binary.BigEndian, uint32(len(response))); err != nil {
						result <- err
						return
					}
					if _, err := io.WriteString(server, response); err != nil {
						result <- err
						return
					}
				}
				result <- nil
			}()
			device := Device{UDID: "hardware", HardwareHash: "stable", Connection: Connected, WDAEndpoint: "existing", Name: "known", Model: "old", OSVersion: "old"}
			readWiFiDisplayValues(ctx, client, &device)
			if err := <-result; err != nil {
				t.Fatal(err)
			}
			if device.UDID != "hardware" || device.HardwareHash != "stable" || device.Connection != Connected || device.WDAEndpoint != "existing" || device.Name != tc.wantName || device.Model != tc.wantModel || device.OSVersion != tc.wantOS {
				t.Fatalf("unexpected device: %+v", device)
			}
		})
	}
}

func TestPairedWiFiDisplayRejectsMismatchedReplies(t *testing.T) {
	for _, reply := range []string{
		metadataReply("ProductType", "name"),
		strings.Replace(metadataReply("DeviceName", "name"), "GetValue", "SetValue", 1),
		strings.Replace(metadataReply("DeviceName", "name"), "</dict>", "<key>Value</key><string>other</string></dict>", 1),
		strings.Replace(metadataReply("DeviceName", "name"), ">name</string>", "><array/></string>", 1),
		metadataReply("DeviceName", "name") + "<dict/>",
	} {
		if _, err := decodeDisplayValue([]byte(reply), "DeviceName"); err == nil {
			t.Fatal("accepted malformed or mismatched reply")
		}
	}
}

func TestPairedWiFiDisplayCancellationAndSize(t *testing.T) {
	for _, oversized := range []bool{false, true} {
		client, server := net.Pipe()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		result := make(chan struct{})
		device := Device{Name: "keep"}
		go func() { defer close(result); defer client.Close(); readWiFiDisplayValues(ctx, client, &device) }()
		var size uint32
		server.SetDeadline(time.Now().Add(time.Second))
		if err := binary.Read(server, binary.BigEndian, &size); err != nil {
			t.Fatal(err)
		}
		if _, err := io.CopyN(io.Discard, server, int64(size)); err != nil {
			t.Fatal(err)
		}
		if oversized {
			if err := binary.Write(server, binary.BigEndian, uint32(32<<10+1)); err != nil {
				t.Fatal(err)
			}
		} else {
			cancel()
		}
		select {
		case <-result:
		case <-time.After(300 * time.Millisecond):
			t.Fatal("did not interrupt query")
		}
		cancel()
		server.Close()
		if device.Name != "keep" {
			t.Fatal("lost existing display value")
		}
	}
}
