package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

var errUpdateHandedOff = errors.New("Runner 已开始更新交接")

func (u *desktopUpdater) attempted(r desktopRelease) bool {
	data, err := os.ReadFile(filepath.Join(u.cacheDir, "last-install-attempt"))
	return !errors.Is(err, os.ErrNotExist) && (err != nil || string(data) == r.SHA256)
}

func (u *desktopUpdater) recordAttempt(r desktopRelease) error {
	f, err := os.CreateTemp(u.cacheDir, ".install-attempt-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(r.SHA256); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), filepath.Join(u.cacheDir, "last-install-attempt"))
}

func (u *desktopUpdater) installRelease(ctx context.Context, runner *supervisor, executable string, offered *stagedDesktopRelease, progress func(string), quit func(), restartInstalled func() error) error {
	progress("等待当前用例、人工确认和结果回传完成…")
	reservation, err := runner.reserveUpdate(ctx)
	if err != nil {
		return err
	}
	handedOff := false
	defer func() {
		// Keep the old tray from starting a worker between the helper's
		// acknowledgement and Wails releasing its single-instance lock.
		if !handedOff {
			reservation.release(ctx.Err() == nil)
		}
	}()

	progress("正在重新核对可安装的版本…")
	fresh, err := u.check(ctx, offered.path)
	if err != nil || fresh == nil || *fresh != *offered {
		return errors.New("等待期间更新信息已变更，请重新检查")
	}
	if u.automatic {
		if err := u.recordAttempt(fresh.release); err != nil {
			return errors.New("无法记录更新尝试，已暂缓安装")
		}
		tx, err := prepareSelfUpdate(ctx, executable, u.version, fresh)
		if err != nil {
			return errors.New("应用签名、版本或安装位置未通过更新检查")
		}
		defer func() {
			if !handedOff {
				_ = tx.Rollback()
			}
		}()
		if err := reservation.stopIdle(ctx); err != nil {
			return err
		}
		if err := startDesktopRelaunch(ctx, executable, tx.ID(), u.configPath); err != nil {
			return errors.New("新版 Runner 未能接手更新，可从菜单重试")
		}
		handedOff = true
		_ = reservation.connection.Close()
		quit()
		return errUpdateHandedOff
	}
	if err := reservation.stopIdle(ctx); err != nil {
		return err
	}
	const systemBundle = "/Applications/花火 Runner.app"
	systemExecutable := filepath.Join(systemBundle, "Contents", "MacOS", "HuahuoRunner")
	progress("等待系统 Installer 完成或取消安装…")
	installerErr := u.open(ctx, fresh.path)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if executable != systemExecutable {
		if installerErr != nil {
			return errors.New("系统 Installer 未能完成，点此重新检查")
		}
		return nil
	}
	if err = validateInstalledUpdate(ctx, systemBundle, fresh.source.teamID, fresh.release); err != nil {
		priorRelease := fresh.release
		priorRelease.Version = u.version
		if validateInstalledUpdate(ctx, systemBundle, fresh.source.teamID, priorRelease) == nil {
			if installerErr != nil {
				return errors.New("安装中止，原版本已保留，可从菜单重试")
			}
			return nil
		}
		// Installer changed the executable but the installed build does not match
		// the offer. Do not run its companion using the old tray's credentials.
		handedOff = true
		_ = reservation.connection.Close()
		return errors.New("已安装的程序与发布版本不符，请检查安装结果后重新打开")
	}
	if err = restartInstalled(); err != nil {
		handedOff = true
		_ = reservation.connection.Close()
		return errors.New("请退出并重新打开已更新的花火 Runner")
	}
	return nil
}

func relaunchInstalledDesktop(executable, configPath string) error {
	return syscall.Exec(executable, []string{executable, "--config", configPath}, os.Environ())
}
