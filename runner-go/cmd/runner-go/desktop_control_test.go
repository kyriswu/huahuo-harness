package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"huahuo.dev/harness/runner/runner"
)

func desktopTestListener(t *testing.T) *net.UnixListener {
	t.Helper()
	// AF_UNIX paths have a short platform-dependent limit.
	dir, err := os.MkdirTemp("/tmp", "runner-watch-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	l, err := net.ListenUnix("unix", &net.UnixAddr{Net: "unix", Name: filepath.Join(dir, "ctl")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func TestDesktopWatchLifecycle(t *testing.T) {
	listener := desktopTestListener(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// The desktop may connect before the worker acquires its state lock.
	queued, err := net.Dial("unix", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer queued.Close()
	end, err := serveDesktopControl(listener, cancel, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(end)
	io.WriteString(queued, "WATCH\n")
	queued.SetReadDeadline(time.Now().Add(2 * time.Second))
	var ready [6]byte
	if _, err := io.ReadFull(queued, ready[:]); err != nil || string(ready[:]) != "READY\n" {
		t.Fatal("pending watcher lost during startup")
	}
	dial := func() net.Conn {
		t.Helper()
		c, err := net.DialTimeout("unix", listener.Addr().String(), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(5 * time.Second))
		return c
	}
	watch := func() net.Conn {
		t.Helper()
		c := dial()
		if _, err := io.WriteString(c, "WATCH\n"); err != nil {
			t.Fatal(err)
		}
		var reply [6]byte
		if _, err := io.ReadFull(c, reply[:]); err != nil || string(reply[:]) != "READY\n" {
			t.Fatalf("expected READY, got %q, %v", reply, err)
		}
		return c
	}
	expectClosed := func(c net.Conn) {
		t.Helper()
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		var one [1]byte
		if _, err := c.Read(one[:]); !errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET) {
			t.Fatalf("expected server to close connection, got %v", err)
		}
	}

	watch().Close()
	for _, invalid := range []string{"STOP\n", "watch\n", strings.Repeat("X", 64)} {
		c := dial()
		io.WriteString(c, invalid)
		expectClosed(c)
	}
	c := watch()
	io.WriteString(c, "BAD\n")
	expectClosed(c)
	peer, stop := watch(), watch()
	if ctx.Err() != nil {
		t.Fatal("disconnect or malformed input stopped the runner")
	}
	io.WriteString(stop, "STOP\n")
	select {
	case <-ctx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("STOP did not initiate graceful shutdown")
	}
	stop.SetReadDeadline(time.Now().Add(30 * time.Millisecond))
	var one [1]byte
	if _, err := stop.Read(one[:]); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("STOP connection closed before runner cleanup: %v", err)
	}
	partial := dial()
	io.WriteString(partial, "WA")
	end()
	expectClosed(stop)
	expectClosed(peer)
	expectClosed(partial)
}

func TestDesktopDrainBelongsToItsSocket(t *testing.T) {
	for _, phase := range []string{"before ready", "after ready"} {
		t.Run(phase, func(t *testing.T) {
			listener := desktopTestListener(t)
			drain := runner.NewUpdateDrain()
			end, err := serveDesktopControl(listener, func() { t.Error("drain stopped worker") }, drain)
			if err != nil {
				t.Fatal(err)
			}
			defer end()
			type response struct {
				conn net.Conn
				line string
				err  error
			}
			replies := make(chan response, 2)
			var clients []net.Conn
			for range 2 {
				c, err := net.Dial("unix", listener.Addr().String())
				if err != nil {
					t.Fatal(err)
				}
				defer c.Close()
				clients = append(clients, c)
				c.SetDeadline(time.Now().Add(5 * time.Second))
				if _, err := io.WriteString(c, "DRAIN\n"); err != nil {
					t.Fatal(err)
				}
				go func() {
					line, err := bufio.NewReader(c).ReadString('\n')
					replies <- response{c, line, err}
				}()
			}
			rejected := <-replies
			if rejected.line != "BUSY\n" || rejected.err != nil {
				t.Fatalf("second reservation should be rejected: %+v", rejected)
			}
			owner := clients[0]
			if owner == rejected.conn {
				owner = clients[1]
			}
			if phase == "after ready" {
				store, err := runner.NewJournalStore(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(context.Background())
				done := make(chan error, 1)
				service := runner.Service{Store: store, UpdateDrain: drain}
				go func() { done <- service.Run(ctx) }()
				ack := <-replies
				cancel() // Stop the isolated scheduler before freeing its reservation.
				if err := <-done; err != nil {
					t.Fatal(err)
				}
				if ack.conn != owner || ack.err != nil || ack.line != "DRAINED\n" {
					t.Fatalf("missing explicit idle acknowledgement: %+v", ack)
				}
			}
			if _, _, ok := drain.Reserve(); ok {
				t.Fatal("socket lost its reservation before disconnect")
			}
			owner.Close()
			deadline := time.Now().Add(2 * time.Second)
			for {
				if _, release, ok := drain.Reserve(); ok {
					release()
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("disconnected desktop left scheduling blocked")
				}
				time.Sleep(time.Millisecond)
			}
		})
	}
}

func TestInheritedDesktopControl(t *testing.T) {
	// Descriptor 3 belongs to the Go test runtime in the parent in some builds.
	// Exercise the real ExtraFiles contract in an isolated child.
	if want := os.Getenv("HUAHUO_TEST_DESKTOP_INHERIT"); want != "" {
		l, err := inheritedDesktopControl()
		if err == nil && l != nil {
			defer l.Close()
			var end func()
			end, err = serveDesktopControl(l, func() {}, nil)
			if err == nil {
				defer end()
			}
		}
		if want == "bad" {
			if err == nil {
				t.Fatal("invalid descriptor accepted")
			}
			return
		}
		if err != nil || (l != nil) != (want == "valid") {
			t.Fatalf("unexpected inheritance status: %v", err)
		}
		return
	}
	check := func(flag, want string, file *os.File) {
		t.Helper()
		cmd := exec.Command(os.Args[0], "-test.run=^TestInheritedDesktopControl$")
		cmd.Env = []string{"HUAHUO_TEST_DESKTOP_INHERIT=" + want}
		if flag != "" {
			cmd.Env = append(cmd.Env, desktopControlEnv+"="+flag)
		}
		if file != nil {
			cmd.ExtraFiles = []*os.File{file}
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("child failed: %s, %v", out, err)
		}
	}
	l := desktopTestListener(t)
	fd, err := l.File()
	if err != nil {
		t.Fatal(err)
	}
	defer fd.Close()
	check("", "none", nil)
	check("4", "bad", fd)
	check("3", "valid", fd)
	if _, err := os.Stat(l.Addr().String()); err != nil {
		t.Fatal("child removed desktop-owned listener path")
	}
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer read.Close()
	defer write.Close()
	check("3", "bad", read)
	endpoints, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	socket := os.NewFile(uintptr(endpoints[0]), "client")
	defer socket.Close()
	defer syscall.Close(endpoints[1])
	check("3", "bad", socket)
	bound, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	boundFile := os.NewFile(uintptr(bound), "bound-only")
	defer boundFile.Close()
	if err := syscall.Bind(bound, &syscall.SockaddrUnix{Name: l.Addr().String() + "-idle"}); err != nil {
		t.Fatal(err)
	}
	check("3", "bad", boundFile)
}
