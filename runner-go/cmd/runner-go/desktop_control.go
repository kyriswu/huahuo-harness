package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"syscall"
	"time"

	"huahuo.dev/harness/runner/runner"
)

const desktopControlEnv = "HUAHUO_DESKTOP_CONTROL_FD"

func inheritedDesktopControl() (*net.UnixListener, error) {
	value, ok := os.LookupEnv(desktopControlEnv)
	if !ok {
		return nil, nil
	}
	if value != "3" {
		return nil, errors.New("invalid inherited desktop control descriptor")
	}
	// Take ownership before starting any external tools. FileListener duplicates
	// the descriptor with close-on-exec; only the desktop manages the socket path.
	const fd = 3
	addr, err := syscall.Getsockname(fd)
	if local, unix := addr.(*syscall.SockaddrUnix); err != nil || !unix || local.Name == "" {
		return nil, errors.New("desktop control requires a bound Unix socket")
	}
	file := os.NewFile(fd, "desktop-control")
	defer file.Close()
	listener, err := net.FileListener(file)
	if err != nil {
		return nil, errors.New("could not adopt desktop control listener")
	}
	control, ok := listener.(*net.UnixListener)
	if !ok || control.Addr().Network() != "unix" {
		listener.Close()
		return nil, errors.New("desktop control requires a Unix stream listener")
	}
	os.Unsetenv(desktopControlEnv)
	return control, nil
}

// Darwin does not implement SO_ACCEPTCONN for Unix sockets. A short accept
// distinguishes a listening socket with no pending peer from an invalid one.
// Preserve the first watcher if the desktop already connected during startup.
func pendingDesktopWatcher(listener *net.UnixListener) (*net.UnixConn, error) {
	if err := listener.SetDeadline(time.Now().Add(25 * time.Millisecond)); err != nil {
		return nil, err
	}
	first, err := listener.AcceptUnix()
	if err != nil && !errors.Is(err, os.ErrDeadlineExceeded) {
		return nil, errors.New("desktop control descriptor is not listening")
	}
	if err := listener.SetDeadline(time.Time{}); err != nil {
		if first != nil {
			first.Close()
		}
		return nil, err
	}
	return first, nil
}

func serveDesktopControl(listener *net.UnixListener, stopRunner context.CancelFunc, drain *runner.UpdateDrain) (func(), error) {
	first, err := pendingDesktopWatcher(listener)
	if err != nil {
		return nil, err
	}
	lifetime, closeWatchers := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		var watchers sync.WaitGroup
		defer watchers.Wait()
		slots := make(chan struct{}, 16)
		for {
			conn := first
			first = nil
			if conn == nil {
				var err error
				conn, err = listener.AcceptUnix()
				if err != nil {
					if errors.Is(err, net.ErrClosed) || errors.Is(err, syscall.EINVAL) {
						return
					}
					select {
					case <-lifetime.Done():
						return
					case <-time.After(250 * time.Millisecond):
						continue
					}
				}
			}
			select {
			case slots <- struct{}{}:
				watchers.Add(1)
				go func() {
					defer watchers.Done()
					defer func() { <-slots }()
					defer conn.Close()
					interruptRead := context.AfterFunc(lifetime, func() { conn.Close() })
					defer interruptRead()
					watchDesktopControl(lifetime, conn, stopRunner, drain)
				}()
			default:
				conn.Close()
			}
		}
	}()
	return func() {
		closeWatchers()
		listener.Close()
		<-finished
	}, nil
}

func watchDesktopControl(lifetime context.Context, conn *net.UnixConn, stopRunner context.CancelFunc, drain *runner.UpdateDrain) {
	const timeout = 3 * time.Second
	r := bufio.NewReaderSize(conn, 16)
	if conn.SetDeadline(time.Now().Add(timeout)) != nil {
		return
	}
	watch, err := r.ReadSlice('\n')
	if err != nil {
		return
	}
	if string(watch) == "DRAIN\n" {
		reserveDesktopUpdate(lifetime, conn, r, drain)
		return
	}
	if string(watch) != "WATCH\n" {
		return
	}
	if _, err := io.WriteString(conn, "READY\n"); err != nil {
		return
	}
	if conn.SetDeadline(time.Time{}) != nil {
		return
	}
	// A watcher may remain idle for the whole run. Once a command starts,
	// require it to finish promptly and keep the token length bounded.
	if _, err := r.Peek(1); err != nil {
		return
	}
	if conn.SetReadDeadline(time.Now().Add(timeout)) != nil {
		return
	}
	stop, err := r.ReadSlice('\n')
	if err == nil && string(stop) == "STOP\n" {
		stopRunner()
		// EOF tells the desktop that cleanup finished, including any active task.
		<-lifetime.Done()
	}
}

func reserveDesktopUpdate(lifetime context.Context, conn *net.UnixConn, r *bufio.Reader, drain *runner.UpdateDrain) {
	ready, release, ok := drain.Reserve()
	if !ok {
		io.WriteString(conn, "BUSY\n")
		return
	}
	defer release()
	if conn.SetDeadline(time.Time{}) != nil {
		return
	}
	// The socket is the reservation. Detect a disconnect even while a long
	// human handoff is in progress. There are no further client commands.
	disconnected := make(chan struct{})
	go func() {
		_, _ = r.ReadByte()
		close(disconnected)
	}()
	defer func() {
		conn.Close()
		<-disconnected
	}()
	select {
	case <-disconnected:
		return
	case <-lifetime.Done():
		return
	case <-ready:
	}
	if conn.SetWriteDeadline(time.Now().Add(3*time.Second)) != nil {
		return
	}
	if _, err := io.WriteString(conn, "DRAINED\n"); err != nil {
		return
	}
	select {
	case <-disconnected:
	case <-lifetime.Done():
	}
}
