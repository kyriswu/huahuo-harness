package android

import (
	"context"
	"errors"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const phoneInstallPoll = 2 * time.Second
const phoneInstallDefaultWait = 10 * time.Minute

var ErrPhoneInstallTimeout = errors.New("超过等待时间，仍未核实到指定 APK。请在手机上检查下载和安装结果，再重新发起测试。")

// PreparePhoneAPK can open the approved download once on the bound phone.
// beforeOpen must renew authority and persist the supplied absolute deadline.
// A nonzero deadline resumes observation and cannot open the link.
func (s *Session) PreparePhoneAPK(ctx context.Context, options TaskBuildOptions, canOpen bool, deadline time.Time,
	beforeOpen func(context.Context, time.Time) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if options.Build == nil {
		return ErrTaskBuildUnsupported
	}
	hash, version, err := taskBuildPin(options, "phone")
	if err != nil {
		return err
	}
	timeout := phoneInstallDefaultWait
	if options.Build.InstallTimeoutMs != 0 {
		timeout = time.Duration(options.Build.InstallTimeoutMs) * time.Millisecond
	}
	fresh := deadline.IsZero()
	if fresh {
		installed, err := s.InstalledAPK(ctx, options.AppID)
		if err != nil || installed.Matches(hash, version) {
			return err
		}
		if !canOpen {
			return ErrTaskBuildMismatch
		}
		if !approvedLink(options.Build.OSSURL, options.AllowedOrigins) {
			return ErrTaskArtifact
		}
		if beforeOpen == nil {
			return errors.New("无法确认 APK 下载链接的任务租约和执行检查点")
		}
		screen, err := s.ScreenPower(ctx)
		if err != nil {
			return err
		}
		if screen.Display != "on" || screen.Lock != "unlocked" {
			return errors.New("请解锁安卓手机并保持亮屏，再重试 OSS APK 安装。")
		}
		if options.Report != nil {
			options.Report("正在安卓手机上打开 APK 下载链接。")
		}
		deadline = time.Now().Add(timeout).Truncate(time.Millisecond)
	} else if time.Until(deadline) > timeout {
		return ErrTaskArtifact
	}

	wait, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	checkDeadline := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !time.Now().Before(deadline) || errors.Is(wait.Err(), context.DeadlineExceeded) {
			return ErrPhoneInstallTimeout
		}
		return wait.Err()
	}
	verifyWaitingPhone := func() error {
		err := s.Verify(wait)
		if errors.Is(err, ErrIdentity) {
			return err
		}
		if deadlineErr := checkDeadline(); deadlineErr != nil {
			return deadlineErr
		}
		return err
	}
	if err := checkDeadline(); err != nil {
		return err
	}
	if fresh {
		if err := beforeOpen(wait, deadline); err != nil {
			return err
		}
		if err := checkDeadline(); err != nil {
			return err
		}
		if err := s.OpenDownload(wait, options.Build.OSSURL, options.AllowedOrigins); err != nil {
			if errors.Is(err, ErrIdentity) {
				return err
			}
			if deadlineErr := checkDeadline(); deadlineErr != nil {
				return deadlineErr
			}
			if verifyErr := verifyWaitingPhone(); verifyErr != nil {
				return verifyErr
			}
			// The browser may have opened before the command response failed.
			// Let the operator return to the link while the original wait is live.
		}
	}
	if options.Report != nil {
		options.Report(protocol.InstallAndroidDownload)
	}
	for {
		if err := checkDeadline(); err != nil {
			return err
		}
		installed, err := s.InstalledAPK(wait, options.AppID)
		if errors.Is(err, ErrIdentity) {
			return err
		}
		if deadlineErr := checkDeadline(); deadlineErr != nil {
			return deadlineErr
		}
		if err != nil {
			// Package Manager can replace the base path while installing.
			// Retry a read failure only when the same phone is still bound.
			if !errors.Is(err, ErrADB) {
				return err
			}
			if err := verifyWaitingPhone(); err != nil {
				return err
			}
		} else if installed.Matches(hash, version) {
			return nil
		}
		select {
		case <-wait.Done():
			return checkDeadline()
		case <-time.After(phoneInstallPoll):
		}
	}
}
