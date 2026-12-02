//go:build darwin && cgo

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The fake install lives under t.TempDir(). Its candidate is a separate process
// running the actual candidate-side handshake; no installed app is opened.
type relaunchFixture struct {
	path, candidate, old string
	calls                []string
	commitErr            error
}

func (f *relaunchFixture) Executable() string { return f.path }
func (f *relaunchFixture) Swap() error {
	f.calls = append(f.calls, "swap")
	return os.Rename(f.candidate, f.path)
}
func (f *relaunchFixture) Rollback() error {
	f.calls = append(f.calls, "rollback")
	return os.Rename(f.old, f.path)
}
func (f *relaunchFixture) Commit() error {
	f.calls = append(f.calls, "commit")
	return f.commitErr
}

func TestDesktopRelaunchFixtureChild(t *testing.T) {
	mode := os.Getenv("HUAHUO_RELAUNCH_TEST_MODE")
	if mode == "" {
		return
	}
	if mode == "crash" {
		os.Exit(12)
	}
	if mode == "hang" {
		time.Sleep(time.Minute)
		os.Exit(12)
	}
	ack := initDesktopRelaunchAck()
	if ack == nil || !ack() || !ack() || os.Getenv(desktopRelaunchEnv) != "" {
		os.Exit(3)
	}
	if err := os.WriteFile(os.Args[len(os.Args)-1], []byte("new"), 0600); err != nil {
		os.Exit(4)
	}
	os.Exit(0)
}

func waitForRelaunchFile(t *testing.T, path, want string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		data, _ := os.ReadFile(path)
		if string(data) == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("missing %s at %s", want, path)
}

func TestDesktopRelaunchCandidateAndRollback(t *testing.T) {
	for _, mode := range []string{"healthy", "crash", "hang", "commit-error"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			f := &relaunchFixture{path: filepath.Join(dir, "tray"), candidate: filepath.Join(dir, "candidate"), old: filepath.Join(dir, "old")}
			for path, contents := range map[string]string{
				f.candidate: "#!/bin/sh\nexec \"$HUAHUO_RELAUNCH_TEST_EXE\" -test.run=^TestDesktopRelaunchFixtureChild$ -- \"$@\"\n",
				f.old:       "#!/bin/sh\nprintf old > \"$2\"\n",
			} {
				if err := os.WriteFile(path, []byte(contents), 0700); err != nil {
					t.Fatal(err)
				}
			}
			result := filepath.Join(dir, "config with spaces")
			exe, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			t.Setenv("HUAHUO_RELAUNCH_TEST_EXE", exe)
			t.Setenv("HUAHUO_RELAUNCH_TEST_MODE", mode)
			timeout := 10 * time.Second
			if mode == "hang" {
				timeout = 250 * time.Millisecond
			}
			if mode == "commit-error" {
				f.commitErr = errors.New("cleanup failed")
			}
			err = finishDesktopRelaunch(f, result, timeout, func() { f.calls = append(f.calls, "unlock") })
			if (err == nil) != (mode == "healthy") {
				t.Fatalf("unexpected handoff error: %v", err)
			}
			want := "new"
			calls := []string{"swap", "commit"}
			if mode == "crash" || mode == "hang" {
				want, calls = "old", []string{"swap", "rollback", "unlock"}
			}
			if !slices.Equal(f.calls, calls) {
				t.Fatalf("calls = %v, want %v", f.calls, calls)
			}
			waitForRelaunchFile(t, result, want)
		})
	}
}

func TestDesktopRelaunchPeerLossKeepsWorkerStopped(t *testing.T) {
	dir := t.TempDir()
	result := filepath.Join(dir, "worker-started")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	conn, peer, err := relaunchPair()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	cmd := exec.Command(exe, "-test.run=^TestDesktopRelaunchFixtureChild$", "--", result)
	cmd.Env = append(os.Environ(), desktopRelaunchEnv+"=1", "HUAHUO_RELAUNCH_TEST_MODE=healthy")
	cmd.ExtraFiles = []*os.File{peer}
	err = cmd.Start()
	peer.Close()
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := readRelaunchSignal(conn, 'R'); err != nil {
		t.Fatal(err)
	}
	conn.Close() // helper vanished before granting the worker permission
	if err := cmd.Wait(); err == nil || cmd.ProcessState.ExitCode() != 3 {
		t.Fatalf("candidate exit = %v", err)
	}
	if _, err := os.Stat(result); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worker side effect: %v", err)
	}
}

func TestDesktopRelaunchObserverChild(t *testing.T) {
	dir := os.Getenv("HUAHUO_RELAUNCH_TEST_OBSERVER")
	if dir == "" {
		return
	}
	queue, err := watchRelaunchParent(os.Getppid())
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(queue)
	if err := os.WriteFile(filepath.Join(dir, "armed"), []byte("yes"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := waitRelaunchParent(queue, time.Now().Add(12*time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "exited"), []byte("yes"), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestDesktopRelaunchObservesExactParentExit(t *testing.T) {
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", `"$1" -test.run=^TestDesktopRelaunchObserverChild$ & read sentinel`, "old-tray", exe)
	cmd.Env = append(os.Environ(), "HUAHUO_RELAUNCH_TEST_OBSERVER="+dir)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waitForRelaunchFile(t, filepath.Join(dir, "armed"), "yes")
	if _, err := os.Stat(filepath.Join(dir, "exited")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("existing tray reported as exited: %v", err)
	}
	stdin.Close()
	_ = cmd.Wait()
	waitForRelaunchFile(t, filepath.Join(dir, "exited"), "yes")
}
