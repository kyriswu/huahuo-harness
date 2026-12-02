package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The HTTP transport stays in-process. Only the package verifier is substituted;
// downloads, checksums, the private cache, and the second release lookup are real.
func installTestOffer(t *testing.T) (*desktopUpdater, *atomic.Pointer[desktopRelease], *stagedDesktopRelease) {
	t.Helper()
	u, config, release, payload := updateFixture(t)
	current := new(atomic.Pointer[desktopRelease])
	current.Store(&release)
	u.client.Transport = updateTransport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case desktopReleasePath:
			if v := current.Load(); v != nil {
				return manifestResponse(*v), nil
			}
			return updateResponse(http.StatusNoContent, ""), nil
		case desktopReleasePath + "/package":
			return updateResponse(http.StatusOK, payload), nil
		default:
			return nil, errors.New("unexpected update URI")
		}
	})
	u.verify = func(_ context.Context, p, team string, r desktopRelease) error {
		if team != config.DesktopUpdateTeamID || !matchingUpdateFile(p, r) {
			return errors.New("fixture package not authenticated")
		}
		return nil
	}
	staged, err := u.check(t.Context(), "")
	if err != nil || staged == nil {
		t.Fatalf("offer setup: %v", err)
	}
	return u, current, staged
}

// Start a real, harmless child so a premature SIGTERM or a silent restart is
// observable. The test controls its separate DRAIN connection from the socket.
func installTestWorker(t *testing.T, config string) (*supervisor, *os.Process, *net.UnixListener) {
	t.Helper()
	dir, err := os.MkdirTemp("", "hu-i-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "control")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	s := testSupervisor(t, "exec /bin/sleep 120")
	s.configPath = config
	s.controlSocketPath = func(string) (string, error) { return socket, nil }
	childCmd := exec.Command("/bin/sleep", "120")
	if err := childCmd.Start(); err != nil {
		t.Fatal(err)
	}
	handle := &workerHandle{cmd: childCmd}
	child := &runnerProcess{workerHandle: handle, done: make(chan struct{}), stop: make(chan struct{})}
	s.current = child
	go s.supervise(child, handle)
	return s, childCmd.Process, listener
}

func installTestDrain(t *testing.T, listener *net.UnixListener) net.Conn {
	t.Helper()
	if err := listener.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
		t.Fatal(err)
	}
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	// No second connection can attach to the fake worker. A later supervisor
	// restart will instead create its own fresh listening socket at this path.
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if err := conn.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || line != "DRAIN\n" {
		t.Fatalf("expected DRAIN, got %q, %v", line, err)
	}
	return conn
}

func installTestCall(ctx context.Context, u *desktopUpdater, s *supervisor, stage *stagedDesktopRelease) <-chan error {
	result := make(chan error, 1)
	go func() {
		result <- u.installRelease(ctx, s, filepath.Join(filepath.Dir(u.configPath), "tray"), stage, func(string) {}, func() {}, func() error { return errors.New("unexpected system app relaunch") })
	}()
	return result
}
func awaitInstallTest[T any](t *testing.T, c <-chan T) T {
	t.Helper()
	select {
	case value := <-c:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for updater")
		var zero T
		return zero
	}
}
func assertInstallWorkerUnchanged(t *testing.T, s *supervisor, p *os.Process) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.updateReserved || s.current == nil || s.current.stopping || s.current.workerHandle == nil || s.current.cmd.Process != p || p.Signal(syscall.Signal(0)) != nil {
		t.Fatal("the original worker stopped, changed, or stayed reserved")
	}
}

func TestInstallWaitDoesNotStopWorkerWithStaleOffer(t *testing.T) {
	u, current, stage := installTestOffer(t)
	s, p, l := installTestWorker(t, u.configPath)
	var opened atomic.Bool
	u.open = func(context.Context, string) error { opened.Store(true); return nil }
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := installTestCall(ctx, u, s, stage)
	conn := installTestDrain(t, l)
	current.Store(nil)
	if _, err := io.WriteString(conn, "DRAINED\n"); err != nil {
		t.Fatal(err)
	}
	if err := awaitInstallTest(t, done); err == nil {
		t.Fatal("accepted withdrawn release")
	}
	if opened.Load() {
		t.Fatal("opened withdrawn release")
	}
	var b [1]byte
	if _, err := conn.Read(b[:]); !errors.Is(err, io.EOF) {
		t.Fatalf("worker never received drain release: %v", err)
	}
	assertInstallWorkerUnchanged(t, s, p)
}

func TestInstallCanceledBeforeDRAINEDResumesSameWorker(t *testing.T) {
	u, _, stage := installTestOffer(t)
	s, p, l := installTestWorker(t, u.configPath)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := installTestCall(ctx, u, s, stage)
	conn := installTestDrain(t, l)
	cancel()
	if err := awaitInstallTest(t, done); err == nil {
		t.Fatal("accepted canceled drain")
	}
	var b [1]byte
	if _, err := conn.Read(b[:]); !errors.Is(err, io.EOF) {
		t.Fatalf("drain connection retained: %v", err)
	}
	assertInstallWorkerUnchanged(t, s, p)
}

func TestInstallSystemInstallerWaitsBeforeRestoringWorker(t *testing.T) {
	u, _, stage := installTestOffer(t)
	s, p, l := installTestWorker(t, u.configPath)
	entered := make(chan string, 1)
	finished := make(chan struct{})
	u.open = func(ctx context.Context, path string) error {
		entered <- path
		select {
		case <-finished:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := installTestCall(ctx, u, s, stage)
	conn := installTestDrain(t, l)
	if _, err := io.WriteString(conn, "DRAINED\n"); err != nil {
		t.Fatal(err)
	}
	if path := awaitInstallTest(t, entered); path != stage.path {
		t.Fatal("Installer opened a different artifact")
	}
	if s.status().Running || s.start() == nil {
		t.Fatal("worker was available during Installer")
	}
	select {
	case <-done:
		t.Fatal("installer returned before completion")
	default:
	}
	close(finished)
	if err := awaitInstallTest(t, done); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.updateReserved || s.current == nil || s.current.workerHandle == nil || s.current.cmd.Process.Pid == p.Pid {
		t.Fatal("original installation did not restart its worker after Installer returned")
	}
}

func TestInstallAttemptDigestSuppressesAutomaticRetryAcrossRestarts(t *testing.T) {
	u, _, stage := installTestOffer(t)
	if err := u.recordAttempt(stage.release); err != nil {
		t.Fatal(err)
	}
	// Re-create the updater to exercise persistence across application launches.
	restarted := newDesktopUpdater(u.configPath, u.version, u.arch)
	restarted.client = u.client
	restarted.verify = u.verify
	restarted.automatic = true
	var attempts atomic.Int32
	restarted.install = func(_ context.Context, offer *stagedDesktopRelease, _ func(string)) error {
		if offer.release != stage.release {
			return errors.New("unexpected staged release")
		}
		attempts.Add(1)
		return nil
	}
	ready := make(chan string, 3)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go restarted.run(ctx, func(_ string, _ bool, version string) {
		if version != "" {
			ready <- version
		}
	}, func(string) {})
	for range 2 {
		restarted.request()
		if awaitInstallTest(t, ready) != stage.release.Version || attempts.Load() != 0 {
			t.Fatal("retried an already attempted release automatically")
		}
	}
	restarted.requestOpen()
	if awaitInstallTest(t, ready) != stage.release.Version || attempts.Load() != 1 {
		t.Fatal("manual retry did not override the attempt marker")
	}
	other := stage.release
	other.SHA256 = "6c22145f31b8401e5acf486e74da0c04e1389b1d4fbb6b8641e3213d2fe59912"
	if restarted.attempted(other) {
		t.Fatal("an attempt marker blocked a different digest")
	}
}

func TestInstallRecordsPreflightRejectionWithoutStoppingWorker(t *testing.T) {
	u, _, stage := installTestOffer(t)
	u.automatic = true
	s, process, listener := installTestWorker(t, u.configPath)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := installTestCall(ctx, u, s, stage)
	conn := installTestDrain(t, listener)
	if _, err := io.WriteString(conn, "DRAINED\n"); err != nil {
		t.Fatal(err)
	}
	// The tray is deliberately outside ~/Applications. No package can be
	// installed on this path, but the failed digest still needs remembering.
	if err := awaitInstallTest(t, done); err == nil || !u.attempted(stage.release) {
		t.Fatal("failed local preparation did not suppress a repeated automatic drain")
	}
	assertInstallWorkerUnchanged(t, s, process)
}
