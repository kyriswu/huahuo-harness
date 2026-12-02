//go:build darwin && cgo

package main

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func newSelfTransactionFixture(t *testing.T) (*selfUpdateTransaction, string) {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tr := &selfUpdateTransaction{id: rand.Text(), parent: filepath.Join(home, "Applications"), record: selfUpdateRecord{Team: "TEST123456", Arch: runtime.GOARCH, OldVersion: "1.0.0", NewVersion: "1.0.1"}}
	if err := os.MkdirAll(tr.stage(), 0700); err != nil {
		t.Fatal(err)
	}
	installed := filepath.Join(tr.parent, selfUpdateApp)
	for path, version := range map[string]string{installed: tr.record.OldVersion, tr.candidate(): tr.record.NewVersion} {
		binary := filepath.Join(path, selfUpdateBinary)
		if err := os.MkdirAll(filepath.Dir(binary), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binary, []byte(version), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if tr.area, err = selfDirectoryID(tr.stage()); err != nil {
		t.Fatal(err)
	}
	if tr.record.Installed, err = selfDirectoryID(installed); err != nil {
		t.Fatal(err)
	}
	if tr.record.Candidate, err = selfDirectoryID(tr.candidate()); err != nil {
		t.Fatal(err)
	}
	tr.verifyBundle = func(_ context.Context, path, version, arch, team string) error {
		content, err := os.ReadFile(filepath.Join(path, selfUpdateBinary))
		if err != nil || string(content) != version || team != tr.record.Team || arch != runtime.GOARCH {
			return errors.New("fixture signature mismatch")
		}
		return nil
	}
	return tr, home
}

func TestSelfUpdateAtomicSwapAndFinish(t *testing.T) {
	for _, finish := range []string{"commit", "rollback", "abort"} {
		t.Run(finish, func(t *testing.T) {
			tr, _ := newSelfTransactionFixture(t)
			if err := tr.Commit(); err == nil {
				t.Fatal("premature commit accepted")
			}
			expected := tr.record.OldVersion
			if finish != "abort" {
				if err := tr.Swap(); err != nil {
					t.Fatal(err)
				}
				if err := tr.Swap(); err != nil {
					t.Fatal("swap retry", err)
				}
				read, err := os.ReadFile(tr.Executable())
				if err != nil || string(read) != tr.record.NewVersion {
					t.Fatal("new app not live", err)
				}
			}
			if finish == "commit" {
				if err := tr.Commit(); err != nil {
					t.Fatal(err)
				}
				expected = tr.record.NewVersion
			} else if err := tr.Rollback(); err != nil {
				t.Fatal(err)
			}
			read, err := os.ReadFile(tr.Executable())
			if err != nil || string(read) != expected {
				t.Fatal("wrong final binary", err)
			}
			if _, err := os.Lstat(tr.stage()); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("staging retained", err)
			}
		})
	}
}

func TestSelfUpdateDeclinesModifiedCandidateAndReplacedDestination(t *testing.T) {
	tr, _ := newSelfTransactionFixture(t)
	if err := os.WriteFile(filepath.Join(tr.candidate(), selfUpdateBinary), []byte("unexpected"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := tr.Swap(); err == nil {
		t.Fatal("swapped after candidate changed")
	}
	target := filepath.Join(tr.parent, selfUpdateApp)
	if err := os.Rename(target, target+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	for _, operation := range []func() error{tr.Swap, tr.Rollback, tr.Commit} {
		if err := operation(); err == nil {
			t.Fatal("mutated externally replaced destination")
		}
	}
	if _, err := os.Lstat(tr.candidate()); err != nil {
		t.Fatal("lost staged evidence", err)
	}
}

func TestSelfUpdateSupportedInstallLocation(t *testing.T) {
	tr, home := newSelfTransactionFixture(t)
	if err := selfUpdateLocation(home, tr.Executable()); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"/Applications/花火 Runner.app/Contents/MacOS/HuahuoRunner", filepath.Join(home, "Downloads", selfUpdateApp, selfUpdateBinary)} {
		if err := selfUpdateLocation(home, bad); err == nil {
			t.Fatal("accepted alternative install", bad)
		}
	}
	other := filepath.Join(home, "moved")
	if err := os.Rename(tr.parent, other); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, tr.parent); err != nil {
		t.Fatal(err)
	}
	if selfUpdateLocation(home, tr.Executable()) == nil {
		t.Fatal("followed redirected Applications folder")
	}
}

func TestSelfUpdateHandoffTracksLiveLock(t *testing.T) {
	parent := t.TempDir()
	if selfHandoffHeld(parent) {
		t.Fatal("invented pending handoff")
	}
	lock, err := selfHandoffLock(parent)
	if err != nil {
		t.Fatal(err)
	}
	if !selfHandoffHeld(parent) {
		t.Fatal("failed to detect active handoff")
	}
	if dup, err := selfHandoffLock(parent); err == nil {
		dup.Close()
		t.Fatal("accepted competing handoff")
	}
	lock.Close()
	if selfHandoffHeld(parent) {
		t.Fatal("stale lock file prevented relaunch")
	}
	again, err := selfHandoffLock(parent)
	if err != nil {
		t.Fatal(err)
	}
	again.Close()
}

func TestSelfUpdateRejectsUnsignedAndMalformedRecords(t *testing.T) {
	tr, _ := newSelfTransactionFixture(t)
	if err := tr.record.validate(); err != nil {
		t.Fatal(err)
	}
	invalid := tr.record
	invalid.NewVersion = invalid.OldVersion
	if invalid.validate() == nil {
		t.Fatal("accepted downgrade/no-op")
	}
	invalid = tr.record
	invalid.Candidate = invalid.Installed
	if invalid.validate() == nil {
		t.Fatal("accepted a single interchangeable inode")
	}
	if err := verifySelfProcess(context.Background(), tr.record.Team); err == nil {
		t.Fatal("test executable passed Developer ID verification")
	}
	if _, err := openSelfUpdate(context.Background(), "../unexpected"); err == nil {
		t.Fatal("accepted a path as transaction id")
	}
	if err := validateInstalledUpdate(context.Background(), tr.candidate(), tr.record.Team, desktopRelease{Arch: runtime.GOARCH, Version: tr.record.NewVersion}); err == nil {
		t.Fatal("accepted arbitrary install path")
	}
}

func TestSelfUpdatePkgRequiresOnlyExpectedApplication(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"Bom", "PackageInfo"} {
		if err := os.WriteFile(filepath.Join(dir, f), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	app := filepath.Join(dir, "Payload", selfUpdateApp)
	if err := os.MkdirAll(app, 0700); err != nil {
		t.Fatal(err)
	}
	if err := checkSelfPayload(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "Scripts"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := checkSelfPayload(dir); err == nil {
		t.Fatal("ignored installer scripts")
	}
}

func TestSelfUpdateRefusesDamagedRollbackCopy(t *testing.T) {
	tr, _ := newSelfTransactionFixture(t)
	if err := tr.Swap(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tr.candidate(), selfUpdateBinary), []byte("broken"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := tr.Rollback(); err == nil {
		t.Fatal("restored a changed backup")
	}
	got, err := os.ReadFile(tr.Executable())
	if err != nil || string(got) != tr.record.NewVersion {
		t.Fatal("lost running candidate", err)
	}
}
