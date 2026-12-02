package android

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"
)

func TestIdleADBRepairRequiresNativeReachabilityAndAnUnusedLocalDaemon(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	for _, key := range []string{"ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"} {
		t.Setenv(key, "")
	}
	const idle = "p87\ncadb\nf6\nn127.0.0.1:5037\nTST=LISTEN\n"
	for _, tc := range []struct {
		name, inventory, forward, ports string
		want                            bool
	}{
		{"empty local server", "", "", idle, true},
		{"USB or emulator in use", "emulator-5554 device transport_id:1", "", idle, false},
		{"forward exists", "", "serial tcp:4007 tcp:4008", idle, false},
		{"another client is watching", "", "", idle + "p88\ncadb\nTST=ESTABLISHED\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resets := 0
			d := New(Options{ADBPath: "/sdk/adb", Run: func(_ context.Context, _ int, binary string, args ...string) ([]byte, error) {
				if binary == "/usr/sbin/lsof" {
					return []byte(tc.ports), nil
				}
				switch strings.Join(args, " ") {
				case "server-status":
					return []byte("executable_absolute_path: \"/sdk/adb\""), nil
				case "devices -l":
					return []byte("List of devices attached\n" + tc.inventory), nil
				case "forward --list":
					return []byte(tc.forward), nil
				case "kill-server":
					resets++
					return nil, nil
				default:
					t.Fatalf("unexpected %v", args)
					return nil, nil
				}
			}})
			addr := listener.Addr().String()
			d.repairIdleADB(t.Context(), addr)
			if resets != 0 {
				t.Fatal("restarted on one error")
			}
			d.wireless.firstRouteFailure = time.Now().Add(-12 * time.Second)
			d.repairIdleADB(t.Context(), addr)
			d.repairIdleADB(t.Context(), addr)
			if resets > 1 || (resets == 1) != tc.want {
				t.Fatalf("resets = %d", resets)
			}
		})
	}
}
