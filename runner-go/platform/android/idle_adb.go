package android

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// macOS can still reach a paired phone after roaming while the old ADB
// daemon returns EHOSTUNREACH. Never restart a remote or in-use server.
// Called only by the macOS reconnect worker on an advertised or previously verified route.
func (d *Driver) repairIdleADB(ctx context.Context, endpoint string) {
	now := time.Now()
	if now.Before(d.wireless.nextRepair) || !filepath.IsAbs(d.options.ADBPath) {
		return
	}
	for _, key := range []string{"ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"} {
		if os.Getenv(key) != "" {
			return
		}
	}
	age := now.Sub(d.wireless.firstRouteFailure)
	if age > time.Minute {
		d.wireless.firstRouteFailure = now
		return
	}
	if age < 6*time.Second {
		return
	}
	// Check the same endpoint using the Runner's normal network permissions.
	dialer := net.Dialer{Timeout: 350 * time.Millisecond}
	conn, err := dialer.DialContext(ctx, "tcp", endpoint)
	if err != nil {
		return
	}
	conn.Close()
	run := func(args ...string) (string, bool) {
		out, err := d.run(ctx, listLimit, time.Second, d.options.ADBPath, args...)
		return strings.TrimSpace(string(out)), err == nil
	}
	status, ok := run("server-status")
	if !ok || !slices.Contains(strings.Split(status, "\n"), "executable_absolute_path: "+strconv.Quote(d.options.ADBPath)) {
		return
	}
	if rules, ok := run("forward", "--list"); !ok || rules != "" {
		return
	}
	// Use raw inventory here: an emulator, unauthorized or otherwise
	// unsupported transport is still somebody else's connection.
	if list, ok := run("devices", "-l"); !ok || list != "List of devices attached" {
		return
	}
	ports, err := d.run(ctx, listLimit, time.Second, "/usr/sbin/lsof", "-nP", "-iTCP:5037", "-FpcnT")
	if err != nil || !idleADBListener(string(ports)) || ctx.Err() != nil {
		return
	}
	d.wireless.nextRepair = now.Add(10 * time.Minute)
	// The next normal inventory starts the server with the same executable.
	_, _ = run("kill-server")
}

func idleADBListener(output string) bool {
	processes, states := 0, 0
	lines := strings.Split(output, "\n")
	for _, line := range lines {
		switch {
		case strings.HasPrefix(line, "p"):
			processes++
		case strings.HasPrefix(line, "TST="):
			states++
		}
	}
	return processes == 1 && states == 1 && slices.Contains(lines, "cadb") &&
		slices.Contains(lines, "n127.0.0.1:5037") && slices.Contains(lines, "TST=LISTEN")
}
