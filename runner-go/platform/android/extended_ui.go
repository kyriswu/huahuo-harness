package android

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const serverPackage = "io.appium.uiautomator2.server"
const instrument = "io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner"

// Android's am instrument -w hosts the UiAutomation binder in its caller.
// Keep that caller alive on the phone across ADB disconnects. The remote
// shell waits only to deliver normal startup/exit errors while connected.
// Only locally derived lowercase hex can be interpolated in the static command.
func instrumentShell(owner string) string {
	args := ""
	if hashPattern.MatchString(owner) {
		args = " -e " + ownerCapability + " " + owner
	}
	return "nohup setsid am instrument -w -e disableAnalytics true" + args + " " + instrument +
		" </dev/null >/dev/null 2>&1 & wait $!"
}

var ErrExtendedSessionLost error = diagnosticError{"session-lost", "Android UiAutomator2 session ended"}
var errHelperReadUnavailable = fmt.Errorf("%w: Android UI helper unavailable", ErrUI)
var errUnresponsiveHelper = fmt.Errorf("%w: consecutive interrupted helper reads", ErrExtendedSessionLost)
var errEmptyHelper = fmt.Errorf("%w: 辅助服务仍在运行，尚无活动会话", ErrExtendedSessionLost)
var errHelperStartup = errors.New("Android UiAutomator2 启动失败")
var errForeignHelper error = diagnosticError{"helper-occupied", "无法确认这台手机的安卓测试助手是否空闲。请先结束占用这台手机的其他自动化任务，再在批次页点「回归测试」。若确认没有其他任务且仍受阻，请重启手机、解锁并重新连接后再试。"}
var errDetachedHelper = fmt.Errorf("%w: 助手端口已关闭", errForeignHelper)

const ownerCapability = "huahuo:runnerOwner"

// Retain a domain-separated node key only. Neither this key nor the node's
// bearer credential crosses ADB. The on-device marker is reusable only for
// the same node, hardware, run and app; a transport/lease change is harmless.
func (o *Options) SetHelperIdentity(credential string) {
	if credential == "" || o.NodeID == "" {
		return
	}
	mac := hmac.New(sha256.New, []byte(credential))
	_, _ = fmt.Fprintf(mac, "huahuo/uia2/node/v1\x00%s", o.NodeID)
	o.helperKey = mac.Sum(nil)
}

func (s *Session) helperOwner(app, run string) string {
	if len(s.driver.options.helperKey) == 0 || run == "" {
		return ""
	}
	mac := hmac.New(sha256.New, s.driver.options.helperKey)
	_, _ = fmt.Fprintf(mac, "%s\x00%s\x00%s", s.hardwareHash, run, app)
	return hex.EncodeToString(mac.Sum(nil))
}

var uiReference = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,100}$`)

func NeedsExtendedUI(l Locator) bool {
	return (l.Using == "xpath" && focusedInputPosition(l) == 0 && exactUniqueLabelXPath(l) == "" && focusDescription(l) == "") ||
		(l.Using == "-android uiautomator" && exactDualLabel(l.Value) == "" && !inputInstance.MatchString(l.Value))
}

type extendedUI struct {
	client             *http.Client
	url, port, id, pid string
	app, owner         string
	managed            bool
	readFailures       int
	process            *exec.Cmd
	exited             chan struct{}
}

func (u *extendedUI) request(ctx context.Context, verb, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, verb, u.url+path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := u.client.Do(req)
	if err != nil {
		select {
		case <-u.exited:
			// The detached instrumentation on the phone may still own a live session.
			return errors.Join(ErrExtendedSessionLost, err)
		default:
			return err
		}
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, hierarchyLimit+1))
	if err != nil {
		return err
	}
	if len(raw) > hierarchyLimit {
		return ErrUI
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var response struct{ Value struct{ Error string } }
		_ = json.Unmarshal(raw, &response)
		switch response.Value.Error {
		case "invalid session id", "no such driver":
			return ErrExtendedSessionLost
		case "invalid selector", "invalid argument":
			return ErrLocator
		case "stale element reference", "no such element":
			return ErrUI
		}
		if resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode >= 500 {
			return fmt.Errorf("%w: Android UI driver returned HTTP %d", errHelperReadUnavailable, resp.StatusCode)
		}
		if resp.StatusCode == 429 {
			return fmt.Errorf("%w: Android UI driver returned HTTP %d", ErrUI, resp.StatusCode)
		}
		return fmt.Errorf("Android UI driver returned HTTP %d", resp.StatusCode)
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return errors.Join(ErrUI, io.ErrUnexpectedEOF)
	}
	var envelope struct{ Value json.RawMessage }
	if err := json.Unmarshal(raw, &envelope); err != nil || len(envelope.Value) == 0 {
		return ErrUI
	}
	if out != nil {
		return json.Unmarshal(envelope.Value, out)
	}
	return nil
}

// Only read-only requests may request session recovery. A slow single query,
// a caller's step deadline, and write requests never trigger replacement.
func (u *extendedUI) read(ctx context.Context, verb, path string, body, out any) error {
	err := u.request(ctx, verb, path, body, out)
	if ctx.Err() != nil {
		return err
	}
	if !interruptedHelperRead(err) {
		u.readFailures = 0
		return err
	}
	u.readFailures++
	if u.readFailures >= 2 {
		return errors.Join(errUnresponsiveHelper, err)
	}
	return errors.Join(ErrUI, err)
}

func interruptedHelperRead(err error) bool {
	var network net.Error
	return errors.Is(err, errHelperReadUnavailable) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EPIPE) || errors.Is(err, net.ErrClosed) ||
		(errors.As(err, &network) && network.Timeout())
}

// A page read and an independent session probe distinguish a stalled helper
// from a single slow lookup. Only repeat reads, never business actions.
func (s *Session) readHelper(ctx context.Context, verb, path string, body, out any) error {
	u := s.extended
	if verb != http.MethodGet && !(verb == http.MethodPost && strings.HasSuffix(path, "/elements")) {
		return errors.New("helper recovery accepts only read-only requests")
	}
	err := u.read(ctx, verb, path, body, out)
	if ctx.Err() != nil || !u.managed || u.pid == "" || !interruptedHelperRead(err) {
		return err
	}
	probe, stop := context.WithTimeout(ctx, time.Second)
	id, probeErr := u.listedSession(probe, u.app, u.owner)
	stop()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if probeErr == nil {
		if id == "" {
			return errEmptyHelper
		}
		if id != u.id {
			return errForeignHelper
		}
		if !errors.Is(err, errUnresponsiveHelper) {
			return err
		}
	} else if !interruptedHelperRead(probeErr) {
		return errors.Join(err, probeErr)
	}
	if _, wakeErr := s.recoverStalledHelper(ctx, u, u.pid); wakeErr != nil {
		return errors.Join(ErrExtendedSessionLost, wakeErr)
	}
	if err := u.read(ctx, verb, path, body, out); err != nil {
		return errors.Join(ErrExtendedSessionLost, err)
	}
	s.rememberHelper(u.owner, u.pid, u.id)
	s.helperRecoveryNote += " 已从原步骤重新读取界面。"
	return nil
}

func (s *Session) helperPID(ctx context.Context) string {
	out, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pidof", serverPackage)
	value := strings.TrimSpace(string(out))
	n, parse := strconv.Atoi(value)
	if err != nil || parse != nil || n <= 1 || strconv.Itoa(n) != value {
		return ""
	}
	return value
}

func (u *extendedUI) listedSession(ctx context.Context, app, owner string) (string, error) {
	if owner == "" {
		return "", errForeignHelper
	}
	var sessions []struct {
		ID           string `json:"id"`
		SessionID    string `json:"sessionId"`
		Capabilities struct {
			Owner string `json:"huahuo:runnerOwner"`
			App   string `json:"appPackage"`
		} `json:"capabilities"`
	}
	if err := u.request(ctx, "GET", "/sessions", nil, &sessions); err != nil {
		return "", err
	}
	if sessions != nil && len(sessions) == 0 {
		return "", nil
	}
	if len(sessions) != 1 {
		return "", errForeignHelper
	}
	entry := sessions[0]
	id := entry.SessionID
	if id == "" {
		id = entry.ID
	}
	if !uiReference.MatchString(id) || (entry.ID != "" && entry.ID != id) ||
		(app != "" && entry.Capabilities.App != app) || !hmac.Equal([]byte(entry.Capabilities.Owner), []byte(owner)) {
		return "", errForeignHelper
	}
	return id, nil
}

func (u *extendedUI) ownedSession(ctx context.Context, app, owner string) (string, error) {
	id, err := u.listedSession(ctx, app, owner)
	if err != nil && !errors.Is(err, errForeignHelper) {
		return "", fmt.Errorf("%w: 无法从手机读取 Android 辅助会话以核实归属: %w", ErrExtendedSessionLost, err)
	}
	if err == nil && id == "" {
		err = errEmptyHelper
	}
	return id, err
}

func (s *Session) helperForward(ctx context.Context) (*extendedUI, error) {
	raw, err := s.command(ctx, smallLimit, commandTimeout, "forward", "tcp:0", "tcp:6790")
	if err != nil {
		return nil, err
	}
	port := strings.TrimSpace(string(raw))
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port {
		return nil, ErrADB
	}
	return &extendedUI{port: port, url: "http://127.0.0.1:" + port, client: &http.Client{
		Transport: &http.Transport{}, Timeout: 8 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (s *Session) removeForward(ctx context.Context, u *extendedUI) error {
	u.client.CloseIdleConnections()
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	_, err := s.command(cleanup, smallLimit, commandTimeout, "forward", "--remove", "tcp:"+u.port)
	return err
}

// A failed pidof can mean either an absent process or a lost ADB route.
func (s *Session) helperServicePresent(ctx context.Context) (bool, error) {
	if s.helperPID(ctx) != "" {
		return true, nil
	}
	table, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "ps", "-A", "-o", "PID,PPID,ARGS")
	if err != nil {
		return false, err
	}
	header, rows, ok := strings.Cut(strings.TrimSpace(string(table)), "\n")
	if !ok || strings.Join(strings.Fields(header), " ") != "PID PPID ARGS" {
		return false, ErrADB
	}
	for _, row := range strings.Split(rows, "\n") {
		fields := strings.Fields(row)
		if len(fields) >= 3 && fields[2] == serverPackage {
			return true, nil
		}
	}
	return false, s.Verify(ctx)
}

// Inspect the live session before releasing a detached launcher. A different
// client can create a new session in the same UiAutomator2 service process.
func (s *Session) retireHelper(ctx context.Context, owner string, u *extendedUI) (bool, error) {
	attached := u != nil
	inspected, deleted, uncertain := false, false, false
	verifySession := func(probe context.Context) error {
		inspected = true
		server := u
		if server == nil {
			forward, err := s.helperForward(probe)
			if err != nil {
				return err
			}
			server = forward
			defer s.removeForward(probe, server)
		}
		if server.pid != "" {
			if pid := s.helperPID(probe); pid != "" && pid != server.pid {
				return errForeignHelper
			}
		}
		read, stop := context.WithTimeout(probe, 800*time.Millisecond)
		id, err := server.listedSession(read, server.app, owner)
		stop()
		if err == nil && server.id != "" && id != "" && server.id != id {
			return errForeignHelper
		}
		if err == nil && id != "" {
			// Even after a successful native dump the HTTP session can still
			// reject the next case. Close the exact session while it is reachable.
			end, stop := context.WithTimeout(probe, time.Second)
			err = server.request(end, "DELETE", "/session/"+id, nil, nil)
			stop()
			deleted = err == nil
		}
		var transport *net.OpError
		if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &transport) || errors.Is(err, io.EOF) || errors.Is(err, ErrExtendedSessionLost) {
			uncertain = true
			return probe.Err()
		}
		return err
	}
	released, err := s.releaseWatcher(ctx, owner, verifySession)
	if err != nil {
		return false, err
	}
	// The Android binder caller and WebDriver server may exit separately.
	// If a previous attempt could only free the binder, finish the HTTP close
	// from its signed receipt when the service becomes reachable again.
	if !inspected {
		prior, err := s.pendingHelperOwner()
		if err != nil {
			return false, err
		}
		if prior == owner {
			present, err := s.helperServicePresent(ctx)
			if err != nil {
				return false, err
			}
			if present {
				if err := verifySession(ctx); err != nil {
					return false, err
				}
			}
		}
	}
	if uncertain {
		if attached && !released {
			return false, ErrExtendedSessionLost
		}
		return released, nil
	}
	return released || deleted, s.clearHelperOwner(owner)
}

// Bind recovery to an executing case. A cold Runner may inherit a detached
// launcher from a completed case on this same phone.
func (s *Session) PrepareHelperCase(ctx context.Context, app, run string) error {
	s.caseCtx = ctx
	s.caseOwner = s.helperOwner(app, run)
	if s.caseOwner == "" {
		return nil
	}
	owner, err := s.pendingHelperOwner()
	if err != nil {
		return errors.Join(errForeignHelper, err)
	}
	if owner == "" || owner == s.caseOwner {
		return nil
	}
	if err := s.checkHelperForwards(ctx, ""); err != nil {
		return err
	}
	cleaned, err := s.retireHelper(ctx, owner, nil)
	if err != nil {
		return err
	}
	pending, err := s.pendingHelperOwner()
	if err != nil {
		return errors.Join(errForeignHelper, err)
	}
	if pending == owner {
		if err := s.recoverPreviousHelper(ctx, app, owner); err != nil {
			return err
		}
		cleaned = true
	}
	if cleaned {
		s.helperRecoveryNote = "已释放上一条用例残留的安卓测试助手，继续当前用例。"
	}
	return nil
}

func (s *Session) StartExtendedUI(ctx context.Context, app, run string) error {
	err := s.startExtendedUI(ctx, app, run)
	if err != nil {
		s.helperChecked = false // Recheck the packages on the next recovery attempt.
	}
	if errors.Is(err, errDetachedHelper) {
		released, releaseErr := s.releaseIdleHelper(ctx)
		if releaseErr != nil {
			return releaseErr
		}
		if released {
			return s.startExtendedUI(ctx, app, run)
		}
		return errForeignHelper
	}
	if errors.Is(err, errHelperStartup) && ctx.Err() == nil {
		if repair := s.ensureHelper(ctx, true, nil); repair != nil {
			return repair
		}
		return s.startExtendedUI(ctx, app, run)
	}
	// A resumed complex step cannot fall back to Android's native selector
	// engine. Rebuild once if our old launcher has lost its WebDriver session.
	if !errors.Is(err, errEmptyHelper) || ctx.Err() != nil || s.caseOwner == "" {
		return err
	}
	owner, readErr := s.pendingHelperOwner()
	if readErr != nil {
		return readErr
	}
	if owner != s.caseOwner || owner != s.helperOwner(app, run) {
		return errForeignHelper
	}
	released, releaseErr := s.retireHelper(ctx, owner, nil)
	if releaseErr != nil {
		return releaseErr
	}
	if !released {
		return err
	}
	s.helperRecoveryNote = "已释放失去会话的安卓测试助手，重新建立当前步骤的控件连接。"
	return s.startExtendedUI(ctx, app, run)
}

func (s *Session) startExtendedUI(ctx context.Context, app, run string) error {
	if s.extended != nil {
		return nil
	}
	if !validApp(app) {
		return ErrLocator
	}
	if err := s.Verify(ctx); err != nil {
		return err
	}
	if err := s.EnsureHelperInstalled(ctx); err != nil {
		return err
	}
	check, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	u, err := s.helperForward(check)
	if err != nil {
		return err
	}
	s.extended = u
	ready := false
	defer func() {
		if !ready {
			cleanup, stop := context.WithTimeout(context.Background(), 4*time.Second)
			defer stop()
			_ = s.CloseExtendedUI(cleanup)
		}
	}()
	u.app, u.owner = app, s.helperOwner(app, run)
	probe, stopProbe := context.WithTimeout(check, 3*time.Second)
	probeErr := u.request(probe, "GET", "/status", nil, nil)
	stopProbe()
	if err := check.Err(); err != nil {
		return err
	}
	if probeErr == nil || (interruptedHelperRead(probeErr) && s.helperPID(check) != "") {
		// A failed status probe alone says nothing about session ownership.
		read, stopRead := context.WithTimeout(check, 3*time.Second)
		id, err := u.ownedSession(read, app, u.owner)
		stopRead()
		if err != nil {
			if probeErr == nil || !interruptedHelperRead(err) || check.Err() != nil {
				return err
			}
			if s.caseOwner != "" && s.caseOwner == u.owner && closedHelperPort(probeErr) && closedHelperPort(err) {
				watcher, readErr := s.watcherPID(check, u.owner)
				if readErr != nil {
					return errForeignHelper
				}
				if watcher == "" {
					return errDetachedHelper
				}
			}
			wake, stopWake := context.WithTimeout(ctx, 18*time.Second)
			defer stopWake()
			check = wake
			id, err = s.recoverStalledHelper(check, u, s.helperPID(check))
			if err != nil {
				if errors.Is(err, errForeignHelper) {
					return errForeignHelper
				}
				return errors.Join(ErrExtendedSessionLost, err)
			}
		}
		if err := s.Verify(check); err != nil {
			return err
		}
		u.id = id
		if err := u.configure(check); err != nil {
			// A failed reattach owns only this new forward. Leave the original
			// session available for the next bounded attempt.
			u.id = ""
			return err
		}
		if u.owner != "" {
			if err := s.trackHelperOwner(u.owner); err != nil {
				u.id = ""
				return err
			}
			u.managed = true
		}
		u.pid = s.helperPID(check)
		s.rememberHelper(u.owner, u.pid, id)
		ready = true
		return nil
	}
	if s.helperPID(check) != "" {
		return fmt.Errorf("%w: 手机已有 Android 辅助进程，暂不能核实其会话", ErrExtendedSessionLost)
	}
	if err := s.Verify(check); err != nil {
		return err
	}
	// This companion belongs to the current case or device preparation.
	cmd := exec.CommandContext(ctx, s.driver.options.ADBPath, "-t", s.transportID, "shell", instrumentShell(u.owner))
	if u.owner != "" {
		if err := s.trackHelperOwner(u.owner); err != nil {
			return err
		}
		u.managed = true
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	u.process = cmd
	u.exited = make(chan struct{})
	go func() { _ = cmd.Wait(); close(u.exited) }()
	ticker := time.NewTicker(180 * time.Millisecond)
	defer ticker.Stop()
	for {
		if u.request(check, "GET", "/status", nil, nil) == nil {
			break
		}
		select {
		case <-u.exited:
			return errHelperStartup
		case <-check.Done():
			return check.Err()
		case <-ticker.C:
		}
	}
	var created struct{ SessionID string }
	caps := map[string]any{"appPackage": app}
	if u.owner != "" {
		caps[ownerCapability] = u.owner
	}
	if err := u.request(check, "POST", "/session", map[string]any{"capabilities": map[string]any{"alwaysMatch": map[string]any{}, "firstMatch": []any{caps}}}, &created); err != nil {
		return err
	}
	if !uiReference.MatchString(created.SessionID) {
		return ErrUI
	}
	u.id = created.SessionID
	u.pid = s.helperPID(check)
	if err := u.configure(check); err != nil {
		return err
	}
	if err := s.Verify(check); err != nil {
		return err
	}
	s.rememberHelper(u.owner, u.pid, u.id)
	ready = true
	return nil
}

func (u *extendedUI) configure(ctx context.Context) error {
	return u.request(ctx, "POST", "/session/"+u.id+"/appium/settings", map[string]any{"settings": map[string]any{"waitForIdleTimeout": 1000, "waitForSelectorTimeout": 1000}}, nil)
}

func (s *Session) CloseExtendedUI(ctx context.Context) error {
	u := s.extended
	if u == nil {
		return nil
	}
	s.extended = nil
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if s.caseCtx != nil {
		stop := context.AfterFunc(s.caseCtx, cancel)
		defer stop()
		if s.caseCtx.Err() != nil {
			cancel()
		}
	}
	var err error
	if ctx.Err() == nil {
		if u.managed {
			var released bool
			released, err = s.retireHelper(ctx, u.owner, u)
			if released && err == nil {
				s.helperRecoveryNote = "已释放本次用例的安卓测试助手连接。"
			}
		} else if u.id != "" {
			grace, stop := context.WithTimeout(ctx, time.Second)
			err = u.request(grace, "DELETE", "/session/"+u.id, nil, nil)
			stop()
		}
	}
	if u.process != nil {
		_ = u.process.Process.Kill()
	}
	return errors.Join(err, s.removeForward(ctx, u))
}

// Write once to the same UiAutomator2 element whose app and bounds were checked.
func (s *Session) TypeText(ctx context.Context, app string, locator Locator, text string) error {
	nodes, err := s.extendedMatches(ctx, app, locator)
	if err != nil {
		return err
	}
	if len(nodes) != 1 || !nodes[0].Enabled || s.extended == nil {
		return ErrLocator
	}
	u := s.extended
	base := "/session/" + u.id + "/element/" + nodes[0].helperRef
	var password string
	if err := s.readHelper(ctx, "GET", base+"/attribute/password", nil, &password); err != nil {
		return err
	}
	if password != "false" {
		return ErrLocator
	}
	if err := s.checkForeground(ctx, app); err != nil {
		return err
	}
	return u.request(ctx, "POST", base+"/value", map[string]any{"text": text, "replace": false}, nil)
}

func (s *Session) extendedMatches(ctx context.Context, app string, l Locator) ([]Node, error) {
	u := s.extended
	if u == nil {
		return nil, ErrLocator
	}
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	if err := s.checkForeground(ctx, app); err != nil {
		return nil, err
	}
	var refs []map[string]string
	path := "/session/" + u.id
	if err := s.readHelper(ctx, "POST", path+"/elements", map[string]string{"strategy": l.Using, "selector": l.Value}, &refs); err != nil {
		return nil, err
	}
	if refs == nil {
		return nil, ErrUI
	}
	var nodes []Node
	for _, ref := range refs {
		id := ref["element-6066-11e4-a52e-4f735466cecf"]
		if id == "" {
			id = ref["ELEMENT"]
		}
		if !uiReference.MatchString(id) {
			return nil, ErrUI
		}
		base := path + "/element/" + id
		node := Node{helperRef: id}
		if err := s.readHelper(ctx, "GET", base+"/attribute/package", nil, &node.PackageName); err != nil {
			return nil, err
		}
		if node.PackageName != app {
			continue
		}
		var rect struct{ X, Y, Width, Height int }
		if err := s.readHelper(ctx, "GET", base+"/rect", nil, &rect); err != nil {
			return nil, err
		}
		node.Bounds = Bounds{rect.X, rect.Y, rect.X + rect.Width, rect.Y + rect.Height}
		for _, flag := range []struct {
			name   string
			target *bool
		}{{"displayed", &node.Visible}, {"enabled", &node.Enabled}} {
			var value string
			if err := s.readHelper(ctx, "GET", base+"/attribute/"+flag.name, nil, &value); err != nil {
				return nil, err
			}
			v, err := strconv.ParseBool(value)
			if err != nil {
				return nil, ErrUI
			}
			*flag.target = v
		}
		if err := s.readHelper(ctx, "GET", base+"/text", nil, &node.Text); err != nil {
			return nil, err
		}
		if node.Visible && !node.Bounds.rect().Empty() {
			nodes = append(nodes, node)
		}
	}
	if len(nodes) == 0 {
		// A helper can expose only system windows even while ADB reports
		// the expected activity. Check the source only on a negative lookup.
		tree, err := s.Hierarchy(ctx, app)
		if err != nil {
			return nil, err
		}
		if s.extended != u {
			// A native tree can confirm the app is readable, but cannot
			// corroborate a negative result from an expired complex query.
			return nil, ErrExtendedSessionLost
		}
		if !hasAppContent(tree, app) {
			return nil, ErrEmptyHierarchy
		}
		return nil, nil
	}
	if err := s.checkForeground(ctx, app); err != nil {
		return nil, err
	}
	return nodes, s.Verify(ctx)
}
