package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

// The worker keeps the listening socket across a tray crash. Only this user's
// tray can reach it; the cloud and the embedded webview have no access to it.
func workerSocketPath(configPath string) (string, error) {
	config, err := filepath.Abs(configPath)
	if err != nil {
		return "", err
	}
	if real, err := filepath.EvalSymlinks(config); err == nil {
		config = real
	}
	// A short path also works for long macOS home and Application Support paths.
	dir := filepath.Join("/tmp", "huahuo-runner-"+strconv.Itoa(os.Geteuid()))
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || info.Mode().Perm() != 0700 || uint32(os.Geteuid()) != stat.Uid {
		return "", errors.New("本机执行器的控制目录权限异常。")
	}
	hash := sha256.Sum256([]byte(config))
	return filepath.Join(dir, fmt.Sprintf("%x.sock", hash[:16])), nil
}

type workerHandle struct {
	cmd   *exec.Cmd // Present if this tray launched the worker.
	watch net.Conn  // Present if this tray reattached to the worker.
}

func (w *workerHandle) wait() {
	if w.cmd != nil {
		_ = w.cmd.Wait()
		return
	}
	_, _ = io.Copy(io.Discard, w.watch)
	_ = w.watch.Close()
}

func (w *workerHandle) stop() error {
	if w.cmd != nil {
		return w.cmd.Process.Signal(syscall.SIGTERM)
	}
	_ = w.watch.SetWriteDeadline(time.Now().Add(time.Second))
	_, err := io.WriteString(w.watch, "STOP\n")
	return err
}

func openManagedWorker(path string, cmd *exec.Cmd) (*workerHandle, error) {
	// Serialize stale-socket recovery with other tray launches. The lock is
	// released as soon as the listener is handed off, even if the tray crashes.
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	if err := syscall.Flock(int(dir.Fd()), syscall.LOCK_EX); err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("本机执行器的控制路径被其他文件占用。")
		}
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			return watchManagedWorker(conn)
		}
		if !errors.Is(err, syscall.ECONNREFUSED) && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	case !errors.Is(err, os.ErrNotExist):
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	defer listener.Close()
	file, err := listener.File()
	if err != nil {
		return nil, err
	}
	defer file.Close()
	cmd.ExtraFiles = []*os.File{file}
	cmd.Env = append(os.Environ(), "HUAHUO_DESKTOP_CONTROL_FD=3")
	if err := cmd.Start(); err != nil {
		return nil, errors.New("无法启动本机执行器。请检查应用包内的 runner-go。")
	}
	listener.SetUnlinkOnClose(false)
	return &workerHandle{cmd: cmd}, nil
}

func watchManagedWorker(conn net.Conn) (*workerHandle, error) {
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	var ready [6]byte
	if _, err := io.WriteString(conn, "WATCH\n"); err == nil {
		if _, err := io.ReadFull(conn, ready[:]); err == nil && string(ready[:]) == "READY\n" {
			_ = conn.SetDeadline(time.Time{})
			return &workerHandle{watch: conn}, nil
		}
	}
	_ = conn.Close()
	return nil, errors.New("现有执行器没有确认接管。请稍后再从本机设置启动。")
}
