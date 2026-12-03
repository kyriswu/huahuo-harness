package android

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

var ErrHelperApproval = errors.New("请在这台手机上确认安装测试助手。如果没有弹窗，请检查开发者选项是否允许通过 USB 安装。")
var errHelperInstallPending = errors.New("手机尚未确认测试助手安装成功。")

func RetryableHelperCheck(err error) bool {
	return errors.Is(err, ErrHelperApproval) || errors.Is(err, errHelperInstallPending) || errors.Is(err, errForeignHelper) ||
		errors.Is(err, ErrUI) || errors.Is(err, ErrForeground) || errors.Is(err, ErrExtendedSessionLost) || errors.Is(err, context.DeadlineExceeded)
}

type helperBundle [2]struct{ name, path, digest string }

func readHelperBundle(dir string) (helperBundle, error) {
	bundle := helperBundle{{name: serverPackage}, {name: serverPackage + ".test"}}
	if dir == "" {
		return bundle, nil // Standalone Runner can use an externally provisioned helper.
	}
	for i, file := range []string{"server.apk", "server-test.apk"} {
		item := &bundle[i]
		item.path = filepath.Join(dir, file)
		f, err := os.Open(item.path)
		if err != nil {
			return bundle, errors.New("Runner 自带的测试助手安装包不可读，请更新 Runner")
		}
		h := sha256.New()
		n, err := io.Copy(h, io.LimitReader(f, maxAPKBytes+1))
		f.Close()
		if err != nil || n == 0 || n > maxAPKBytes {
			return bundle, errors.New("Runner 自带的测试助手安装包不完整，请更新 Runner")
		}
		item.digest = fmt.Sprintf("%x", h.Sum(nil))
	}
	return bundle, nil
}

// Only the helper payloads and the page-read contract affect this receipt.
func (d *Driver) HelperRevision() string {
	b, err := d.helperBundle()
	if err != nil {
		return "uia2-page-v1:unavailable"
	}
	return "uia2-page-v1:" + b[0].digest + ":" + b[1].digest
}

func (s *Session) helperRegistered(ctx context.Context) (bool, error) {
	output, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pm", "list", "instrumentation", serverPackage)
	return installStatus(output, "instrumentation:"+instrument+" (target="+serverPackage+")"), err
}

// A case that needs extended locators does one cheap registration check.
// Inspect installed bytes only for onboarding, a tool update or a repair.
func (s *Session) EnsureHelperInstalled(ctx context.Context) error {
	if s.helperChecked {
		return nil
	}
	return s.ensureHelper(ctx, false, nil)
}

func (s *Session) ensureHelper(ctx context.Context, checkBuild bool, report func(string)) error {
	if err := s.Verify(ctx); err != nil {
		return err
	}
	registered, err := s.helperRegistered(ctx)
	if err != nil {
		return err
	}
	if registered && !checkBuild {
		// Android may retain the instrumentation package after its target was removed.
		present, err := s.appPresent(ctx, serverPackage)
		if err != nil {
			return err
		}
		if present {
			s.helperChecked = true
			return nil
		}
		registered = false
	}
	bundle, err := s.driver.helperBundle()
	if err != nil {
		return err
	}
	if bundle[0].path == "" {
		if !registered {
			return errors.New("缺少测试助手。请在 Mac 上使用附带 Android 测试助手的 Runner，或为这台手机安装匹配的 UiAutomator2 辅助包")
		}
		s.helperChecked = true
		return nil
	}
	var replace [2]bool
	for i, item := range bundle {
		state, err := s.InstalledAPK(ctx, item.name)
		if err != nil {
			return err
		}
		replace[i] = !state.Matches(item.digest, "")
	}
	if !registered && !replace[0] && !replace[1] {
		replace = [2]bool{true, true}
	}
	if replace[0] || replace[1] {
		present, err := s.helperServicePresent(ctx)
		if err != nil {
			return err
		}
		if present {
			released, err := s.releaseIdleHelper(ctx)
			if err != nil {
				return err
			}
			if !released {
				return errForeignHelper // Replacing an APK would terminate this process.
			}
		}
	}
	for i, item := range bundle {
		if !replace[i] {
			continue
		}
		if err := s.Verify(ctx); err != nil {
			return err
		}
		output, installErr := s.watchAPKInstall(ctx, report, func() ([]byte, error) {
			return s.command(ctx, smallLimit, 90*time.Second, "install", "--no-incremental", "-r", "-t", "--pkg", item.name, item.path)
		})
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// ADB may lose the reply after Package Manager commits the install.
		state, err := s.InstalledAPK(ctx, item.name)
		if err != nil {
			return err
		}
		if !state.Matches(item.digest, "") {
			if errors.Is(installErr, ErrAPKInstallRestricted) || errors.Is(installErr, ErrAPKInstallCancelled) {
				return ErrHelperApproval
			}
			if installErr != nil || !installStatus(output, "Success") {
				return errHelperInstallPending
			}
			return errors.New("手机上的测试助手与 Runner 安装包不匹配")
		}
	}
	if replace[0] || replace[1] {
		registered, err = s.helperRegistered(ctx)
		if err != nil {
			return err
		}
		if !registered {
			return errors.New("测试助手已安装但尚未注册，请检查手机是否禁用了 UiAutomator2 辅助应用")
		}
		s.helperRecoveryNote = "已补齐并核验安卓测试助手，继续当前用例。"
	}
	s.helperChecked = true
	return nil
}

// Use the foreground app as found. No launch, tap or native-dump fallback
// can satisfy this check. Leave only the verification result on the Mac.
func (s *Session) ProbeHelper(ctx context.Context, report func(string)) (err error) {
	const run = "@device-preparation"
	app, err := s.Foreground(ctx)
	if err != nil {
		return err
	}
	if err := s.PrepareHelperCase(ctx, app, run); err != nil {
		return err
	}
	if err := s.ensureHelper(ctx, true, report); err != nil {
		return err
	}
	// An on-device installer may have briefly changed the foreground.
	after, err := s.Foreground(ctx)
	if err != nil {
		return err
	}
	if after != app {
		app = after
		if err := s.PrepareHelperCase(ctx, app, run); err != nil {
			return err
		}
	}
	if err := s.StartExtendedUI(ctx, app, run); err != nil {
		return err
	}
	defer func() { err = errors.Join(err, s.CloseExtendedUI(ctx)) }()
	nodes, err := s.Hierarchy(ctx, app)
	if err != nil {
		return err
	}
	if s.extended == nil || !hasAppContent(nodes, app) {
		return fmt.Errorf("测试助手还没有读到当前页面的控件，请保持手机解锁：%w", ErrEmptyHierarchy)
	}
	return nil
}
