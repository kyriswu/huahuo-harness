package android

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestCachedHelperRequiresClosedListenerAndCachedUID(t *testing.T) {
	for _, err := range []error{io.EOF, fmt.Errorf("forward: %w", syscall.ECONNRESET), syscall.ECONNREFUSED} {
		if !closedHelperPort(err) {
			t.Fatal(err)
		}
	}
	for _, err := range []error{nil, context.DeadlineExceeded, context.Canceled, errors.New("unexpected status 500")} {
		if closedHelperPort(err) {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		state, pid string
		release    bool
	}{
		{"18 (CACHED_RECENT)", "3060", true}, {"19 (CACHED_EMPTY)", "3060", true},
		{"2 (TOP)", "3060", false}, {"10 (SERVICE)", "3060", false}, {"Unknown command: get-uid-state", "3060", false}, {"19 (CACHED_EMPTY)", "3061", false},
	} {
		env := fmt.Sprintf("pidof(){ echo %s; }\nstat(){ echo 10300; }\ncmd(){ echo '%s'; }\nam(){ echo \"am $*\"; }\n", tc.pid, tc.state)
		out, _ := exec.Command("/bin/sh", "-c", env+fmt.Sprintf(killCachedHelper, "3060")).CombinedOutput()
		released := strings.TrimSpace(string(out)) == "am kill --user current io.appium.uiautomator2.server\nrequested"
		if released != tc.release {
			t.Fatalf("%+v: %q", tc, out)
		}
	}
}

func TestIdleHelperProtectsOtherMacOrADBRoute(t *testing.T) {
	const serial = "TESTHONOR325"
	const route = "adb-test._adb-tls-connect._tcp"
	for _, tc := range []struct {
		forward, serial string
		allow           bool
	}{
		{"", "", true},
		{route + " tcp:45001 tcp:6790", serial, false},
		{"wireless (2) tcp:45001 tcp:6790", serial, false},
		{"wireless (2) tcp:45001 tcp:6790", "", false},
		{"other tcp:45001 tcp:6790", "OTHERPHONE12", true},
		{route + " tcp:45300 tcp:9000", "", true},
	} {
		driver := New(Options{ADBPath: "adb", Run: func(_ context.Context, _ int, _ string, args ...string) ([]byte, error) {
			if strings.Join(args, " ") == "forward --list" {
				return []byte(tc.forward), nil
			}
			if len(args) != 5 || args[0] != "-s" || !strings.HasPrefix(tc.forward, args[1]+" tcp:") {
				t.Fatalf("unexpected adb command: %q", args)
			}
			return []byte(tc.serial), nil
		}})
		session := Session{driver: driver, connectionID: route, hardwareHash: AndroidHardwareHash(serial)}
		if err := session.checkHelperForwards(context.Background(), ""); (err == nil) != tc.allow {
			t.Fatalf("%s (serial %q): err %v", tc.forward, tc.serial, err)
		}
	}
}

func TestIdleHelperCanConfirmExitOverSlowWirelessADB(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			// The forwarded connection exists, but no WebDriver server is listening.
			defer conn.Close()
			_ = conn.SetReadDeadline(time.Now().Add(time.Second))
			_, _ = http.ReadRequest(bufio.NewReader(conn))
		}
	}()
	const serial = "TESTHONOR325"
	const route = "adb-test._adb-tls-connect._tcp"
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	killed := false
	driver := New(Options{ADBPath: "adb", Run: func(ctx context.Context, _ int, _ string, args ...string) ([]byte, error) {
		command := strings.Join(args, " ")
		switch command {
		case "-t 4 shell pidof " + serverPackage:
			if !killed {
				return []byte("3060"), nil
			}
			return nil, ErrADB
		case "-t 4 forward tcp:0 tcp:6790":
			return []byte(port), nil
		case "-t 4 forward --remove tcp:" + port, "forward --list":
			return nil, nil
		case "-t 4 shell ps -A -o PID,PPID,ARGS":
			if killed {
				timer := time.NewTimer(2200 * time.Millisecond)
				defer timer.Stop()
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-timer.C:
				}
			}
			return []byte("PID PPID ARGS\n100 1 system_server\n"), nil
		case "-t 4 shell getprop ro.serialno":
			return []byte(serial), nil
		case "-t 4 shell " + fmt.Sprintf(killCachedHelper, "3060"):
			killed = true
			return []byte("requested"), nil
		default:
			t.Fatalf("unexpected adb command: %q", args)
			return nil, ErrADB
		}
	}})
	session := Session{driver: driver, connectionID: route, transportID: "4", hardwareHash: AndroidHardwareHash(serial),
		caseCtx: context.Background(), caseOwner: strings.Repeat("a", 64)}
	released, err := session.releaseIdleHelper(context.Background())
	if err != nil || !released || !strings.Contains(session.helperRecoveryNote, "释放了残留进程") {
		t.Fatalf("released=%v, err=%v, note=%q", released, err, session.helperRecoveryNote)
	}
}
