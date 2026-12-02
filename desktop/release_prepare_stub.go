//go:build !darwin || !cgo

package main

import "errors"

func runPrepareDesktopRelease(string, []string) error {
	return errors.New("desktop release preparation requires macOS")
}
