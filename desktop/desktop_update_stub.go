//go:build !darwin || !cgo

package main

import (
	"context"
	"errors"
)

func verifyDesktopPackage(context.Context, string, string, desktopRelease) error {
	return errors.New("macOS 安装包验证不可用。")
}

func openDesktopInstaller(context.Context, string) error {
	return errors.New("macOS Installer 不可用。")
}
