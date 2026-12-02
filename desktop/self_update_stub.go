//go:build !darwin || !cgo

package main

import (
	"context"
	"errors"
	"os"
)

var errSelfUpdateUnavailable = errors.New("此平台不支持用户级 Runner 自动更新。")

type selfUpdateTransaction struct{}

func selfUpdateEligible(string) bool { return false }
func prepareSelfUpdate(context.Context, string, string, *stagedDesktopRelease) (*selfUpdateTransaction, error) {
	return nil, errSelfUpdateUnavailable
}
func openSelfUpdate(context.Context, string) (*selfUpdateTransaction, error) {
	return nil, errSelfUpdateUnavailable
}
func (*selfUpdateTransaction) ID() string         { return "" }
func (*selfUpdateTransaction) Executable() string { return "" }
func (*selfUpdateTransaction) Swap() error        { return errSelfUpdateUnavailable }
func (*selfUpdateTransaction) Rollback() error    { return errSelfUpdateUnavailable }
func (*selfUpdateTransaction) Commit() error      { return errSelfUpdateUnavailable }

func validateInstalledUpdate(context.Context, string, string, desktopRelease) error {
	return errSelfUpdateUnavailable
}
func lockSelfUpdateHandoff(string) (*os.File, error) { return nil, errSelfUpdateUnavailable }
func selfUpdateHandoffActive(string) bool            { return false }
