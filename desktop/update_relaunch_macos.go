//go:build darwin && cgo

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	desktopRelaunchFlag = "--desktop-relaunch-helper"
	desktopRelaunchEnv  = "HUAHUO_DESKTOP_RELAUNCH"
	relaunchWait        = 90 * time.Second
)

type relaunchRequest struct {
	ID     string
	Config string
	Parent int
}

// The helper and candidate each inherit fd 3 once. Nothing listens on the network
// or filesystem. Converting the socket to net.Conn also makes deadlines effective.
func relaunchPair() (net.Conn, *os.File, error) {
	syscall.ForkLock.RLock()
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
	if err != nil {
		syscall.ForkLock.RUnlock()
		return nil, nil, err
	}
	unix.CloseOnExec(fds[0])
	unix.CloseOnExec(fds[1])
	syscall.ForkLock.RUnlock()
	local := os.NewFile(uintptr(fds[0]), "relaunch-local")
	peer := os.NewFile(uintptr(fds[1]), "relaunch-peer")
	conn, err := net.FileConn(local)
	local.Close()
	if err != nil {
		peer.Close()
	}
	return conn, peer, err
}

func inheritedRelaunchConn() (net.Conn, error) {
	unix.CloseOnExec(3)
	f := os.NewFile(3, "relaunch-inherited")
	defer f.Close()
	addr, err := unix.Getpeername(3)
	peer, ok := addr.(*unix.SockaddrUnix)
	if err != nil || !ok || peer.Name != "" {
		return nil, errors.New("桌面更新需要本机匿名交接通道")
	}
	return net.FileConn(f)
}

func readRelaunchSignal(r io.Reader, want byte) error {
	var b [1]byte
	if _, err := io.ReadFull(r, b[:]); err != nil {
		return err
	}
	if b[0] != want {
		return errors.New("桌面更新交接回应无效")
	}
	return nil
}

func startDesktopRelaunch(ctx context.Context, executable, transactionID, configPath string) error {
	if !selfUpdateEligible(executable) || !filepath.IsAbs(configPath) {
		return errors.New("桌面更新仅支持当前用户安装的 Runner 和本机配置")
	}
	conn, peer, err := relaunchPair()
	if err != nil {
		return err
	}
	defer conn.Close()
	cmd := exec.Command(executable, desktopRelaunchFlag)
	cmd.ExtraFiles = []*os.File{peer}
	cmd.Stderr = os.Stderr
	err = cmd.Start()
	peer.Close()
	if err != nil {
		return err
	}
	deadline := time.Now().Add(relaunchWait)
	_ = conn.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	request := relaunchRequest{ID: transactionID, Config: configPath, Parent: os.Getpid()}
	if err = json.NewEncoder(conn).Encode(request); err == nil {
		err = readRelaunchSignal(conn, 'A')
	}
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return fmt.Errorf("旧版交接更新助手失败: %w", err)
	}
	_ = cmd.Process.Release()
	return nil
}

// Register before acknowledging the handoff. This event belongs to this exact
// process even if its numeric PID is subsequently reused.
func watchRelaunchParent(pid int) (int, error) {
	if pid <= 1 || pid != os.Getppid() {
		return -1, errors.New("更新助手的父进程已改变")
	}
	syscall.ForkLock.RLock()
	queue, err := unix.Kqueue()
	if err != nil {
		syscall.ForkLock.RUnlock()
		return -1, err
	}
	unix.CloseOnExec(queue)
	syscall.ForkLock.RUnlock()
	var evt unix.Kevent_t
	unix.SetKevent(&evt, pid, unix.EVFILT_PROC, unix.EV_ADD|unix.EV_ONESHOT)
	evt.Fflags = unix.NOTE_EXIT
	if _, err = unix.Kevent(queue, []unix.Kevent_t{evt}, nil, nil); err != nil {
		unix.Close(queue)
		return -1, err
	}
	return queue, nil
}

func waitRelaunchParent(queue int, until time.Time) error {
	var events [1]unix.Kevent_t
	for time.Until(until) > 0 {
		timeout := unix.NsecToTimespec(time.Until(until).Nanoseconds())
		n, err := unix.Kevent(queue, nil, events[:], &timeout)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			return err
		}
		if n == 1 && events[0].Fflags&unix.NOTE_EXIT != 0 {
			return nil
		}
		break
	}
	return errors.New("旧版 Runner 未在时限内退出")
}

// Called before parsing normal application flags. The helper runs from the old,
// already launched executable while the application bundle is exchanged.
func runDesktopRelaunchHelper(args []string) (bool, int) {
	if len(args) != 1 || args[0] != desktopRelaunchFlag {
		return false, 0
	}
	if err := handleDesktopRelaunch(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return true, 1
	}
	return true, 0
}

func handleDesktopRelaunch() error {
	conn, err := inheritedRelaunchConn()
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(relaunchWait))
	var req relaunchRequest
	if err := json.NewDecoder(io.LimitReader(conn, 16<<10)).Decode(&req); err != nil {
		return err
	}
	if !filepath.IsAbs(req.Config) {
		return errors.New("更新交接的配置路径无效")
	}
	queue, err := watchRelaunchParent(req.Parent)
	if err != nil {
		return err
	}
	defer unix.Close(queue)
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	lease, err := lockSelfUpdateHandoff(executable)
	if err != nil {
		return err
	}
	releaseLease := sync.OnceFunc(func() { lease.Close() })
	defer releaseLease()
	ctx, cancel := context.WithTimeout(context.Background(), relaunchWait)
	defer cancel()
	tx, err := openSelfUpdate(ctx, req.ID)
	if err != nil {
		return err
	}
	if _, err := conn.Write([]byte{'A'}); err != nil {
		return err // The still-running parent owns cleanup if handoff failed.
	}
	if err := waitRelaunchParent(queue, time.Now().Add(relaunchWait)); err != nil {
		return errors.Join(err, tx.Rollback())
	}
	return finishDesktopRelaunch(tx, req.Config, relaunchWait, releaseLease)
}

type relaunchTransaction interface {
	Executable() string
	Swap() error
	Rollback() error
	Commit() error
}

func finishDesktopRelaunch(tx relaunchTransaction, config string, healthTimeout time.Duration, releaseLease func()) error {
	swapErr := tx.Swap()
	if swapErr == nil {
		swapErr = launchDesktopCandidate(tx.Executable(), config, healthTimeout)
	}
	if swapErr == nil {
		// GO permits the worker to claim tasks. From here onward a cleanup
		// failure must never terminate or roll back the running candidate.
		return tx.Commit()
	}
	if err := tx.Rollback(); err != nil {
		return errors.Join(swapErr, fmt.Errorf("旧版恢复失败: %w", err))
	}
	// The restored tray launches normally, so release its startup gate first.
	releaseLease()
	cmd := exec.Command(tx.Executable(), "--config", config)
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return errors.Join(swapErr, fmt.Errorf("旧版已恢复，重新启动失败: %w", err))
	}
	_ = cmd.Process.Release()
	return fmt.Errorf("桌面更新失败，已重新启动旧版: %w", swapErr)
}

func launchDesktopCandidate(path, config string, timeout time.Duration) error {
	conn, peer, err := relaunchPair()
	if err != nil {
		return err
	}
	defer conn.Close()
	cmd := exec.Command(path, "--config", config)
	cmd.Env = append(os.Environ(), desktopRelaunchEnv+"=1")
	cmd.ExtraFiles = []*os.File{peer}
	cmd.Stderr = os.Stderr
	err = cmd.Start()
	peer.Close()
	if err != nil {
		return err
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if err = readRelaunchSignal(conn, 'R'); err == nil {
		_, err = conn.Write([]byte{'G'})
	}
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return fmt.Errorf("新版 Runner 启动确认失败: %w", err)
	}
	_ = cmd.Process.Release()
	return nil
}

// Call before starting child processes. A candidate calls the returned function
// at Wails launch before enabling its worker. Only the helper may send GO.
func initDesktopRelaunchAck() func() bool {
	if os.Getenv(desktopRelaunchEnv) != "1" {
		return nil
	}
	_ = os.Unsetenv(desktopRelaunchEnv)
	conn, err := inheritedRelaunchConn()
	if err != nil {
		return func() bool { return false }
	}
	return sync.OnceValue(func() bool {
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(relaunchWait))
		if _, err := conn.Write([]byte{'R'}); err != nil {
			return false
		}
		return readRelaunchSignal(conn, 'G') == nil
	})
}
