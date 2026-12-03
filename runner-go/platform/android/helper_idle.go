package android

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"syscall"
	"time"
)

func closedHelperPort(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED)
}

// The host list includes other devices and can name the same phone by USB or
// Wi-Fi. Only resolve another route when it actually forwards the helper port.
func (s *Session) checkHelperForwards(ctx context.Context, ownPort string) error {
	list, err := s.driver.run(ctx, listLimit, commandTimeout, s.driver.options.ADBPath, "forward", "--list")
	if err != nil {
		return errForeignHelper
	}
	for _, line := range strings.Split(strings.TrimSpace(string(list)), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if len(fields) < 3 {
			return errForeignHelper
		}
		if fields[len(fields)-1] != "tcp:6790" || fields[len(fields)-2] == "tcp:"+ownPort {
			continue
		}
		route := strings.Join(fields[:len(fields)-2], " ")
		if route == s.connectionID {
			return errForeignHelper
		}
		serial, err := s.driver.run(ctx, smallLimit, commandTimeout, s.driver.options.ADBPath, "-s", route, "shell", "getprop", "ro.serialno")
		id := AndroidHardwareHash(strings.TrimSpace(string(serial)))
		if err != nil || id == "" || id == s.hardwareHash {
			return errForeignHelper
		}
	}
	return nil
}

// am kill lets ActivityManager protect a process that has become active in the
// meantime. Unknown output or an active UID never authorizes a force-stop.
const killCachedHelper = `pid=%s
[ "$(pidof io.appium.uiautomator2.server)" = "$pid" ] || exit 1
uid=$(stat -c %%u "/proc/$pid") || exit 1
case "$uid" in ''|0|*[!0-9]*) exit 1;; esac
state=$(cmd activity get-uid-state "$uid") || exit 1
set -f
set -- $state
[ "$#" = 2 ] || exit 1
case "$1" in ''|*[!0-9]*) exit 1;; esac
case "$2" in '(CACHED_EMPTY)'|'(CACHED_RECENT)') ;; *) exit 1;; esac
[ "$(pidof io.appium.uiautomator2.server)" = "$pid" ] || exit 1
am kill --user current io.appium.uiautomator2.server && echo requested`

func (s *Session) releaseIdleHelper(ctx context.Context) (bool, error) {
	if s.caseCtx == nil || s.caseCtx.Err() != nil || s.caseOwner == "" {
		return false, errForeignHelper
	}
	pid := s.helperPID(ctx)
	if pid == "" {
		// ActivityManager may have already reclaimed it between the two probes.
		present, err := s.helperServicePresent(ctx)
		if !present && err == nil {
			s.helperRecoveryNote = "安卓测试助手已退出，继续核对原步骤。"
		}
		return !present && err == nil, err
	}
	owner, err := s.pendingHelperOwner()
	if err != nil {
		return false, err
	}
	// A client on another Mac doesn't appear in our forward list. A live
	// listener, even one that cannot list its sessions, vetoes retirement.
	forward, err := s.helperForward(ctx)
	if err != nil {
		return false, errForeignHelper
	}
	probe, stop := context.WithTimeout(ctx, time.Second)
	statusErr := forward.request(probe, "GET", "/status", nil, nil)
	stop()
	if err := s.removeForward(ctx, forward); err != nil || !closedHelperPort(statusErr) {
		return false, errForeignHelper
	}
	if err := s.checkHelperForwards(ctx, ""); err != nil {
		return false, err
	}
	watcher, err := s.watcherPID(ctx, s.caseOwner)
	if err != nil || watcher != "" {
		return false, errForeignHelper
	}
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	raw, err := s.command(ctx, smallLimit, commandTimeout, "shell", fmt.Sprintf(killCachedHelper, pid))
	if err != nil || strings.TrimSpace(string(raw)) != "requested" {
		return false, errForeignHelper
	}
	if err := s.waitHelperExit(ctx); err != nil {
		return false, err
	}
	if owner != "" {
		if err := s.clearHelperOwner(owner); err != nil {
			return false, err
		}
	}
	s.helperRecoveryNote = "已确认没有任务在使用安卓测试助手，释放了残留进程，继续核验原步骤。"
	return true, nil
}

func (s *Session) waitHelperExit(ctx context.Context) error {
	// Confirming departure also needs a process table and a device identity
	// read. On wireless ADB those reads can outlast the old two-second window.
	check, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	for {
		present, err := s.helperServicePresent(check)
		if err != nil {
			return err
		}
		if !present {
			return nil
		}
		select {
		case <-check.Done():
			return errForeignHelper
		case <-time.After(100 * time.Millisecond):
		}
	}
}
