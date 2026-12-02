//go:build !darwin || !cgo

package main

import (
	"context"
	"errors"
)

func startDesktopRelaunch(context.Context, string, string, string) error {
	return errors.New("桌面自动更新仅支持 macOS")
}

func runDesktopRelaunchHelper([]string) (bool, int) { return false, 0 }
func initDesktopRelaunchAck() func() bool           { return nil }
