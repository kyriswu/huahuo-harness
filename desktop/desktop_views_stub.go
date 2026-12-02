//go:build !darwin || !cgo

package main

import (
	"errors"
	"net/http"
)

const desktopViewChildFlag = "--desktop-view-child"

type viewCommand struct {
	AdminURL string
}

type desktopViews struct {
	executable string
	settings   http.Handler
}

func (*desktopViews) show(viewCommand) error {
	return errors.New("桌面窗口仅在 macOS 上可用。")
}

func (*desktopViews) stop() {}

func runDesktopViews() error {
	return errors.New("桌面窗口仅在 macOS 上可用。")
}
