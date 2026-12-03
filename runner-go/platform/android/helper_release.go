package android

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

func (s *Session) watcherPID(ctx context.Context, owner string) (string, error) {
	table, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "ps", "-A", "-o", "PID,PPID,ARGS")
	if err != nil {
		return "", err
	}
	header, _, _ := strings.Cut(strings.TrimSpace(string(table)), "\n")
	if strings.Join(strings.Fields(header), " ") != "PID PPID ARGS" {
		return "", errForeignHelper
	}
	return helperWatcherPID(table, owner)
}

// The name enclosed in parentheses in /proc/PID/stat may contain spaces and
// closing parentheses. starttime is field 22 (index 19 after the name).
func watcherStart(stat []byte, pid string) (string, error) {
	raw := string(stat)
	end := strings.LastIndex(raw, ") ")
	if !strings.HasPrefix(raw, pid+" (") || end < 0 {
		return "", ErrADB
	}
	fields := strings.Fields(raw[end+2:])
	if len(fields) <= 19 || !validTransport(fields[19]) {
		return "", ErrADB
	}
	return fields[19], nil
}

// Recheck argv and start time on the phone immediately before TERM. The
// interpolated values are canonical decimal integers or a hex HMAC.
const signalWatcherScript = `pid=%s
[ -d "/proc/$pid" ] || { echo gone; exit; }
args=$(tr '\000' '\n' < "/proc/$pid/cmdline") || exit 1
args=${args#/system/bin/}
suffix='/system/bin
com.android.commands.am.Am
instrument
-w
-e
disableAnalytics
true
-e
huahuo:runnerOwner
%s
io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner'
case "$args" in
  "app_process
$suffix"|"app_process32
$suffix"|"app_process64
$suffix") ;;
  *) echo changed; exit ;;
esac
IFS= read -r stat < "/proc/$pid/stat" || exit 1
set -f
set -- ${stat##*) }
[ "${20}" = "%s" ] || { echo changed; exit; }
kill -TERM "$pid" && echo signalled`

// releaseWatcher targets the device-side caller that holds the UiAutomation
// binder. The caller determines whether to retire this run.
func (s *Session) releaseWatcher(ctx context.Context, owner string, beforeSignal ...func(context.Context) error) (bool, error) {
	if !hashPattern.MatchString(owner) {
		return false, errForeignHelper
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	pid, err := s.watcherPID(ctx, owner)
	if err != nil || pid == "" {
		return false, err
	}
	raw, err := s.command(ctx, smallLimit, commandTimeout, "shell", "cat", "/proc/"+pid+"/stat")
	if err != nil {
		// Normal DELETE can make the watcher disappear while we inspect it.
		if now, readErr := s.watcherPID(ctx, owner); readErr == nil && now == "" {
			return false, s.Verify(ctx)
		}
		return false, err
	}
	start, err := watcherStart(raw, pid)
	if err != nil {
		return false, err
	}
	for _, guard := range beforeSignal {
		if err := guard(ctx); err != nil {
			return false, err
		}
	}
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	now, err := s.watcherPID(ctx, owner)
	if err != nil || now == "" {
		return false, err
	}
	if now != pid {
		return false, errForeignHelper
	}
	cmd := fmt.Sprintf(signalWatcherScript, pid, owner, start)
	result, err := s.command(ctx, smallLimit, commandTimeout, "shell", cmd)
	if err != nil {
		return false, err
	}
	switch strings.TrimSpace(string(result)) {
	case "gone":
		return false, s.Verify(ctx)
	case "changed":
		return false, errForeignHelper
	case "signalled":
	default:
		return false, errors.New("Android 未确认释放测试助手")
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		current, err := s.watcherPID(ctx, owner)
		if err != nil {
			return false, err
		}
		if current == "" {
			return true, s.Verify(ctx)
		}
		if current != pid {
			return false, errForeignHelper
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-ticker.C:
		}
	}
}
