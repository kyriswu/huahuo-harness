//go:build darwin && cgo

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const desktopViewChildFlag = "--desktop-view-child"

type viewCommand struct {
	AdminURL string `json:"adminUrl,omitempty"`
}

type desktopViews struct {
	executable string
	settings   http.Handler
	mu         sync.Mutex
	current    *viewProcess
	stopping   bool
}

type viewProcess struct {
	cmd     *exec.Cmd
	control net.Conn
	reply   *bufio.Reader
	done    chan struct{}
}

func (v *desktopViews) show(command viewCommand) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	for attempt := 0; attempt < 2 && !v.stopping; attempt++ {
		if v.current == nil || viewProcessExited(v.current) {
			process, err := v.start()
			if err != nil {
				return err
			}
			v.current = process
		}
		process := v.current
		if err := process.send(command); err == nil {
			return nil
		}
		_ = process.control.Close()
		select {
		case <-process.done:
		case <-time.After(time.Second):
			return errors.New("窗口进程未能打开窗口。")
		}
	}
	return errors.New("无法打开桌面窗口。")
}

func (v *desktopViews) stop() {
	v.mu.Lock()
	v.stopping = true
	process := v.current
	v.mu.Unlock()
	if process == nil {
		return
	}
	_ = process.control.Close()
	select {
	case <-process.done:
	case <-time.After(3 * time.Second):
		_ = process.cmd.Process.Kill()
		<-process.done
	}
}

func viewProcessExited(process *viewProcess) bool {
	select {
	case <-process.done:
		return true
	default:
		return false
	}
}

func (v *desktopViews) start() (*viewProcess, error) {
	settings, settingsChild, err := privateViewConnection()
	if err != nil {
		return nil, err
	}
	defer settingsChild.Close()
	control, controlChild, err := privateViewConnection()
	if err != nil {
		settings.Close()
		return nil, err
	}
	defer controlChild.Close()
	process := &viewProcess{
		cmd: exec.Command(v.executable, desktopViewChildFlag), control: control,
		reply: bufio.NewReaderSize(control, 64), done: make(chan struct{}),
	}
	process.cmd.ExtraFiles = []*os.File{settingsChild, controlChild}
	if err := process.cmd.Start(); err != nil {
		settings.Close()
		control.Close()
		return nil, err
	}
	link := &privateViewListener{conn: settings, closed: make(chan struct{})}
	server := &http.Server{Handler: v.settings, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 16 << 10}
	go func() { _ = server.Serve(link) }()
	go func() {
		_ = process.cmd.Wait()
		_ = link.Close()
		_ = server.Close()
		_ = control.Close()
		close(process.done)
	}()
	return process, nil
}

func (p *viewProcess) send(command viewCommand) error {
	if err := p.control.SetDeadline(time.Now().Add(7 * time.Second)); err != nil {
		return err
	}
	defer p.control.SetDeadline(time.Time{})
	if err := json.NewEncoder(p.control).Encode(command); err != nil {
		return err
	}
	reply, err := p.reply.ReadSlice('\n')
	if err != nil {
		return err
	}
	if string(reply) != "ok\n" {
		return errors.New("桌面窗口进程拒绝了请求。")
	}
	return nil
}

func privateViewConnection() (net.Conn, *os.File, error) {
	syscall.ForkLock.RLock()
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(fds[0])
		syscall.CloseOnExec(fds[1])
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return nil, nil, err
	}
	local := os.NewFile(uintptr(fds[0]), "desktop-view-parent")
	peer := os.NewFile(uintptr(fds[1]), "desktop-view-child")
	conn, err := net.FileConn(local)
	_ = local.Close()
	if err != nil {
		_ = peer.Close()
		return nil, nil, err
	}
	return conn, peer, nil
}

// The HTTP server receives only the inherited connection. It never binds a port or a socket path.
type privateViewListener struct {
	conn      net.Conn
	accepted  bool
	closed    chan struct{}
	closeOnce sync.Once
}

func (l *privateViewListener) Accept() (net.Conn, error) {
	if !l.accepted {
		l.accepted = true
		return l.conn, nil
	}
	<-l.closed
	return nil, net.ErrClosed
}

func (l *privateViewListener) Addr() net.Addr {
	return l.conn.LocalAddr()
}

func (l *privateViewListener) Close() error {
	l.closeOnce.Do(func() {
		close(l.closed)
		_ = l.conn.Close()
	})
	return nil
}

func runDesktopViews() error {
	_ = os.Unsetenv("FRONTEND_DEVSERVER_URL")
	settings, err := inheritedViewConnection(3)
	if err != nil {
		return err
	}
	defer settings.Close()
	control, err := inheritedViewConnection(4)
	if err != nil {
		return err
	}
	defer control.Close()
	app := application.New(application.Options{
		Name: "花火 Runner",
		Mac: application.MacOptions{
			ActivationPolicy: application.ActivationPolicyAccessory,
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		Assets: application.AssetOptions{Handler: viewSettingsHandler(settings), DisableLogging: true},
	})
	app.Event.OnApplicationEvent(events.Mac.ApplicationDidFinishLaunching, func(*application.ApplicationEvent) {
		activity := &viewActivity{lastOpen: time.Now()}
		go handleViewCommands(app, control, activity)
		go retireClosedViews(app, activity)
	})
	return app.Run()
}

func inheritedViewConnection(fd uintptr) (net.Conn, error) {
	file := os.NewFile(fd, "desktop-view-link")
	defer file.Close()
	return net.FileConn(file)
}

func viewSettingsHandler(settings net.Conn) http.Handler {
	target := &url.URL{Scheme: "http", Host: "private-settings.invalid"}
	proxy := httputil.NewSingleHostReverseProxy(target)
	var dialed atomic.Bool
	proxy.Transport = &http.Transport{
		MaxConnsPerHost: 1, MaxIdleConnsPerHost: 1,
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			if !dialed.CompareAndSwap(false, true) {
				return nil, net.ErrClosed
			}
			return settings, nil
		},
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
		http.Error(w, "本机设置连接已关闭。", http.StatusServiceUnavailable)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// WebKit can supply a POST body without reporting its size. ReverseProxy
		// drops the body when ContentLength is zero. Preserve it as a stream.
		if r.Method == http.MethodPost && r.ContentLength == 0 && r.Body != nil && r.Body != http.NoBody {
			r = r.Clone(r.Context())
			r.ContentLength = -1
		}
		proxy.ServeHTTP(w, r)
	})
}

type viewActivity struct {
	mu       sync.Mutex
	lastOpen time.Time
	retiring bool
}

func handleViewCommands(app *application.App, control net.Conn, activity *viewActivity) {
	defer app.Quit()
	commands := bufio.NewScanner(control)
	commands.Buffer(make([]byte, 512), 4096)
	for commands.Scan() {
		var command viewCommand
		if json.Unmarshal(commands.Bytes(), &command) != nil {
			return
		}
		activity.mu.Lock()
		if activity.retiring {
			activity.mu.Unlock()
			return
		}
		application.InvokeSync(func() {
			if command.AdminURL != "" {
				showAdmin(command.AdminURL)
				return
			}
			focusLocalSettings(app)
		})
		activity.lastOpen = time.Now()
		activity.mu.Unlock()
		if _, err := io.WriteString(control, "ok\n"); err != nil {
			return
		}
	}
}

func focusLocalSettings(app *application.App) {
	if window, exists := app.Window.GetByName(settingsWindowName); exists {
		window.Show()
		window.Focus()
		return
	}
	newSettingsWindow(app).Focus()
}

func retireClosedViews(app *application.App, activity *viewActivity) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for now := range ticker.C {
		activity.mu.Lock()
		if len(app.Window.GetAll()) != 0 || application.InvokeSyncWithResult(adminViewOpen) {
			activity.lastOpen = now
		}
		// Serialize the idle decision with opening a window so a successful
		// command cannot be lost to a previously scheduled teardown.
		activity.retiring = now.Sub(activity.lastOpen) >= 2*time.Second
		retire := activity.retiring
		activity.mu.Unlock()
		if retire {
			app.Quit()
			return
		}
	}
}
