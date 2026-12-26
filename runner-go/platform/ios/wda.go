package ios

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"huahuo.dev/harness/runner/protocol"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	responseLimit   = 6 << 20
	screenshotLimit = 5_500_000
	elementKey      = "element-6066-11e4-a52e-4f735466cecf"
)

var (
	ErrEndpointUnavailable = errors.New("no bound WDA endpoint for this iOS device")
	ErrSessionInUse        = errors.New("the bound WDA endpoint already has an active session")
	ErrAppNotForeground    = errors.New("the approved iOS app is not in the foreground")
	bundlePattern          = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{1,199}$`)
	resourcePattern        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
	codePattern            = regexp.MustCompile(`^[a-z][a-z ]{0,79}$`)
)

// Driver connects only to WDA on the selected device's paired CoreDevice route
// or to a locally configured IP endpoint keyed by its UDID or hardware hash.
type Driver struct {
	Endpoints     map[string]string
	RouteHistory  *WDARouteHistory
	DiagnosticDir string // Local, private storage for failed XCTest launches.
	transport     http.RoundTripper
}

type Session struct {
	goalAudioBaseline   map[string]int
	goalSoundDir        string
	goalPhotoTag        string
	goalSelectedRef     string
	goalFixture         string
	goalFixtureLabel    string
	ID                  string
	appID               string
	base                string
	client              *http.Client
	windowRoute         *Device
	device              Device
	targetName          atomic.Pointer[string]
	targetWasForeground atomic.Bool
	respectSystemAlerts atomic.Bool
}

type CommandError struct {
	Code   string
	Status int
}

type Alert struct {
	Text    string
	Buttons []string
}

func (e *CommandError) Error() string {
	return fmt.Sprintf("WDA returned %s (HTTP %d)", e.Code, e.Status)
}

func IsSessionLost(err error) bool {
	var commandErr *CommandError
	return errors.As(err, &commandErr) && (commandErr.Code == "invalid session id" || commandErr.Code == "no such driver")
}

var wdaHTTPTransport = &http.Transport{
	DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
	ResponseHeaderTimeout: 10 * time.Second,
	IdleConnTimeout:       45 * time.Second,
	MaxIdleConnsPerHost:   2,
}

// Parse a local origin without consulting DNS. Normalize equivalent addresses
// so spelling, implicit ports and UDID/hash aliases cannot bypass ownership.
func parseWDAOrigin(raw string) (*url.URL, netip.AddrPort, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" || (u.Path != "" && u.Path != "/") {
		return nil, netip.AddrPort{}, errors.New("WDA endpoint must be a local HTTP origin")
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	ip, err := netip.ParseAddr(host)
	ip = ip.Unmap()
	if err != nil || !(ip.IsLoopback() || ip.IsPrivate() || ip.Is6() && ip.IsLinkLocalUnicast() && ip.Zone() != "") {
		return nil, netip.AddrPort{}, errors.New("WDA endpoint must be a private or loopback IP address")
	}
	defaultPort := "80"
	if u.Scheme == "https" {
		defaultPort = "443"
	}
	port, err := strconv.ParseUint(first(u.Port(), defaultPort), 10, 16)
	if err != nil || port == 0 {
		return nil, netip.AddrPort{}, errors.New("invalid WDA endpoint port")
	}
	socket := netip.AddrPortFrom(ip, uint16(port))
	u.Host, u.Path = socket.String(), ""
	if ip == netip.IPv6Loopback() {
		// A localhost forward can serve both loopback families on one port.
		socket = netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), uint16(port))
	}
	return u, socket, nil
}

func wdaOwner(key string) string {
	if ValidPhysicalUDID(key) {
		return HardwareHash(key)
	}
	return strings.ToLower(key)
}

func (d Driver) configuredOrigin(owner string) (*url.URL, error) {
	var selected *url.URL
	var socket netip.AddrPort
	for key, raw := range d.Endpoints {
		if raw == "" || wdaOwner(key) != owner {
			continue
		}
		u, addr, err := parseWDAOrigin(raw)
		if err != nil {
			return nil, err
		}
		if selected != nil && selected.String() != u.String() {
			return nil, fmt.Errorf("同一台 iPhone（%.8s）配置了不同的 WDA 地址，请保留一个。", owner)
		}
		selected, socket = u, addr
	}
	if selected != nil {
		return selected, d.checkEndpointOwner(owner, socket)
	}
	return nil, nil
}

func (d Driver) checkEndpointOwner(owner string, socket netip.AddrPort) error {
	for key, raw := range d.Endpoints {
		otherOwner := wdaOwner(key)
		if otherOwner != owner {
			if _, other, err := parseWDAOrigin(raw); err == nil && other == socket {
				return fmt.Errorf("两台 iPhone（%.8s、%.8s）配置了同一个 WDA 地址，请为每台手机设置独立地址。", owner, otherOwner)
			}
		}
	}
	return nil
}

// CheckEndpointBindings reports conflicts even when the phones are offline.
// Individual session opens check only their own mapping so unrelated phones can run.
func (d Driver) CheckEndpointBindings() error {
	for key := range d.Endpoints {
		if _, err := d.configuredOrigin(wdaOwner(key)); err != nil {
			return err
		}
	}
	return nil
}

func (d Driver) endpoint(device Device) (string, error) {
	if !isConnectedDevice(device) {
		return "", ErrEndpointUnavailable
	}
	configured, err := d.configuredOrigin(device.HardwareHash)
	if err != nil {
		return "", err
	}
	if legacyVersion(device.OSVersion) {
		if configured != nil {
			return "", errors.New("iOS 15/16 使用按 UDID 绑定的系统连接，请移除此手机的手动 WDA 地址。")
		}
		return "http://127.0.0.1:8100", nil
	}
	raw := device.WDAEndpoint
	if configured != nil {
		raw = configured.String()
	}
	if device.pairedAddress.IsValid() && configured == nil {
		raw = (&url.URL{Scheme: "http", Host: net.JoinHostPort(device.pairedAddress.String(), wdaPort)}).String()
	}
	if raw == "" {
		return "", ErrEndpointUnavailable
	}
	u, socket, err := parseWDAOrigin(raw)
	if err != nil {
		return "", err
	}
	ip, _ := netip.ParseAddr(u.Hostname())
	if device.pairedAddress.IsValid() {
		if device.pairedAddress.Is4In6() || ip != device.pairedAddress ||
			!(ip.IsPrivate() || ip.Is6() && ip.IsLinkLocalUnicast() && ip.Zone() != "") {
			return "", errors.New("手动 WDA 地址与系统识别的 iPhone 无线地址不一致。请核对设备，或清除手动地址以使用当前配对连接。")
		}
	} else if ip.Zone() != "" || (configured == nil && (!ip.Is6() || !strings.HasPrefix(ip.String(), "fd") || u.Port() != wdaPort || u.Scheme != "http")) {
		return "", ErrEndpointUnavailable
	}
	if configured == nil {
		if err := d.checkEndpointOwner(device.HardwareHash, socket); err != nil {
			return "", err
		}
	}
	return u.String(), nil
}

func (d Driver) connection(device Device) (*Session, error) {
	base, err := d.endpoint(device)
	if err != nil {
		return nil, err
	}
	transport := d.transport
	if transport == nil {
		if legacyVersion(device.OSVersion) {
			transport = newLegacyTransport(device)
		} else {
			transport = wdaHTTPTransport
		}
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   12 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	s := &Session{base: base, client: client, device: device}
	if device.windowTransport != "" {
		if base != device.WDAEndpoint {
			return nil, errors.New("WDA 地址与本次已核实的连接不符。")
		}
		s.windowRoute = &device
	}
	return s, nil
}

type envelope struct {
	SessionID string          `json:"sessionId"`
	Value     json.RawMessage `json:"value"`
}

func (s *Session) request(ctx context.Context, method, route string, body any) (envelope, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return envelope{}, fmt.Errorf("encode WDA request: %w", err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base+route, reader)
	if err != nil {
		return envelope{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	res, err := s.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return envelope{}, ctx.Err()
		}
		return envelope{}, fmt.Errorf("WDA request unavailable: %w", err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, responseLimit+1))
	if err != nil {
		return envelope{}, fmt.Errorf("read WDA response: %w", err)
	}
	if len(data) > responseLimit {
		return envelope{}, errors.New("WDA response exceeds the size limit")
	}
	failureFor := func(code string) error {
		return wdaResponseError(method, route, res.StatusCode, code, res.Header.Get("X-Harness-WDA-Reason"))
	}
	var output envelope
	if err := json.Unmarshal(data, &output); err != nil || output.Value == nil {
		return envelope{}, failureFor("invalid response")
	}
	var failure struct{ Error string }
	if len(output.Value) > 0 && output.Value[0] == '{' {
		_ = json.Unmarshal(output.Value, &failure)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 || failure.Error != "" {
		code := failure.Error
		if !codePattern.MatchString(code) {
			code = "request failed"
		}
		return envelope{}, failureFor(code)
	}
	return output, nil
}

func decodeValue[T any](response envelope) (T, error) {
	var value *T
	if err := json.Unmarshal(response.Value, &value); err != nil || value == nil {
		var zero T
		return zero, errors.New("WDA returned an invalid result")
	}
	return *value, nil
}

func (s *Session) probe(ctx context.Context, expectedBundle string) (string, error) {
	status, err := s.request(ctx, http.MethodGet, "/status", nil)
	if err != nil {
		return "", err
	}
	value, err := decodeValue[struct {
		Ready bool
		OS    struct{ Name string }
		Build struct{ ProductBundleIdentifier string }
	}](status)
	if err != nil || !value.Ready || value.Build.ProductBundleIdentifier == "" ||
		(!strings.EqualFold(value.OS.Name, "iOS") && !strings.EqualFold(value.OS.Name, "iPadOS")) {
		return "", errors.New("the bound endpoint did not report ready iOS WebDriverAgent")
	}
	if expectedBundle != "" && value.Build.ProductBundleIdentifier != expectedBundle && value.Build.ProductBundleIdentifier != strings.TrimSuffix(expectedBundle, ".xctrunner") {
		return "", ErrWDAIdentity
	}
	return status.SessionID, nil
}

// Probe checks whether a paired device has a ready WDA connection without
// creating a session or changing the foreground application.
func (d Driver) Probe(ctx context.Context, device Device) error {
	connection, err := d.connection(device)
	if err != nil {
		return err
	}
	_, err = connection.probe(ctx, device.WDAOptions.BundleID)
	if err != nil && !errors.Is(err, ErrWDAIdentity) && ctx.Err() == nil && device.pairedAddress.IsValid() {
		return errors.New("Mac 已通过 Wi-Fi 识别这台 iPhone，但未能确认运行中的 WDA。请核对这台手机的 WDA 服务，或在配置了 Xcode 的节点上启动 WDA。")
	}
	return err
}

// ProbeWindow does not launch an app or read user text. A status response alone
// cannot prove XCTest can observe the phone.
func (d Driver) ProbeWindow(ctx context.Context, device Device) (err error) {
	s, err := d.OpenSession(ctx, device, springBoard)
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		err = errors.Join(err, s.Close(closeCtx))
	}()
	locked, err := s.IsLocked(ctx)
	if err != nil {
		return err
	}
	if locked {
		return ErrWDAPasscodeRequired
	}
	windows, err := s.FindAll(ctx, "class name", "XCUIElementTypeWindow")
	if err != nil {
		return err
	}
	for _, window := range windows {
		visible, err := s.Displayed(ctx, window)
		if err != nil || visible {
			return err
		}
	}
	return ErrNoVisibleWindow
}

var ErrNoVisibleWindow = errors.New("测试助手还没有读到可见窗口，请在 iPhone 上打开一个页面")

// OpenSession starts a neutral WDA session. Launch is a separate operation so
// reconnecting can verify the foreground without reopening or resetting it.
func (d Driver) OpenSession(ctx context.Context, device Device, bundleID string) (*Session, error) {
	if !bundlePattern.MatchString(bundleID) {
		return nil, errors.New("invalid iOS application bundle ID")
	}
	s, err := d.connection(device)
	if err != nil {
		return nil, err
	}
	active, err := s.probe(ctx, device.WDAOptions.BundleID)
	if err != nil {
		return nil, err
	}
	if active != "" {
		return nil, ErrSessionInUse
	}
	response, err := s.request(ctx, http.MethodPost, "/session", map[string]any{"capabilities": map[string]any{
		"alwaysMatch": map[string]any{"shouldTerminateApp": false},
		"firstMatch":  []map[string]any{{}},
	}})
	if err != nil {
		return nil, err
	}
	id := sessionID(response)
	if !resourcePattern.MatchString(id) {
		return nil, errors.New("WDA did not return a valid session ID")
	}
	s.ID, s.appID = id, bundleID
	return s, nil
}

// AttachSession verifies an existing, journaled session ID without replacing a
// session that could belong to another process.
func (d Driver) AttachSession(ctx context.Context, device Device, bundleID, id string) (*Session, error) {
	if !bundlePattern.MatchString(bundleID) || !resourcePattern.MatchString(id) {
		return nil, errors.New("invalid iOS application or WDA session ID")
	}
	s, err := d.connection(device)
	if err != nil {
		return nil, err
	}
	if device.WDAOptions.BundleID != "" {
		if _, err := s.probe(ctx, device.WDAOptions.BundleID); err != nil {
			return nil, err
		}
	}
	s.ID, s.appID = id, bundleID
	response, err := s.command(ctx, http.MethodGet, "", nil)
	if err != nil {
		return nil, err
	}
	if sessionID(response) != id {
		return nil, errors.New("the active WDA session does not match the journaled session")
	}
	return s, nil
}

func sessionID(response envelope) string {
	var value struct{ SessionID string }
	_ = json.Unmarshal(response.Value, &value)
	return first(value.SessionID, response.SessionID)
}

func (s *Session) command(ctx context.Context, method, suffix string, body any) (envelope, error) {
	if !resourcePattern.MatchString(s.ID) {
		return envelope{}, errors.New("invalid WDA session ID")
	}
	return s.request(ctx, method, "/session/"+url.PathEscape(s.ID)+suffix, body)
}

func (s *Session) Close(ctx context.Context) error {
	_, err := s.command(ctx, http.MethodDelete, "", nil)
	if IsSessionLost(err) {
		return nil
	}
	return err
}

func (s *Session) Foreground(ctx context.Context) (string, error) {
	response, err := s.command(ctx, http.MethodGet, "/wda/activeAppInfo", nil)
	if err != nil {
		s.targetWasForeground.Store(false)
		return "", err
	}
	value, err := decodeValue[struct{ BundleID, Name string }](response)
	if err != nil || value.BundleID != springBoard {
		s.targetWasForeground.Store(err == nil && value.BundleID != "" && value.BundleID == s.appID)
	}
	if err == nil && value.BundleID == s.appID && value.Name != "" && value.Name != "unknown" {
		s.targetName.Store(&value.Name)
	}
	return value.BundleID, err
}

func (s *Session) AppState(ctx context.Context) (int, error) {
	response, err := s.command(ctx, http.MethodPost, "/wda/apps/state", map[string]string{"bundleId": s.appID})
	if err != nil {
		return 0, err
	}
	return decodeValue[int](response)
}

func (s *Session) Launch(ctx context.Context) error {
	_, err := s.command(ctx, http.MethodPost, "/wda/apps/launch", map[string]any{"bundleId": s.appID, "asAppUnderTest": true})
	return err
}

func (s *Session) Activate(ctx context.Context) error {
	_, err := s.command(ctx, http.MethodPost, "/wda/apps/activate", map[string]string{"bundleId": s.appID})
	return err
}

type screenPollKey struct{}

// ObserveLock is the best-effort screen indicator. The foreground case keeps
// priority on transports that serialize access to a paired service.
func (s *Session) ObserveLock(ctx context.Context) (bool, error) {
	return s.IsLocked(context.WithValue(ctx, screenPollKey{}, true))
}

func (s *Session) IsLocked(ctx context.Context) (bool, error) {
	response, err := s.command(ctx, http.MethodGet, "/wda/locked", nil)
	if err != nil {
		return false, err
	}
	return decodeValue[bool](response)
}

func (s *Session) Alert(ctx context.Context) (*Alert, error) {
	textResult, err := s.command(ctx, http.MethodGet, "/alert/text", nil)
	if err != nil {
		var commandErr *CommandError
		if errors.As(err, &commandErr) && commandErr.Code == "no such alert" {
			return nil, nil
		}
		return nil, err
	}
	text, err := decodeValue[string](textResult)
	if err != nil {
		return nil, err
	}
	buttonResult, err := s.command(ctx, http.MethodGet, "/wda/alert/buttons", nil)
	if err != nil {
		return nil, err
	}
	buttons, err := decodeValue[[]string](buttonResult)
	if err != nil {
		return nil, err
	}
	return &Alert{Text: text, Buttons: buttons}, nil
}

// ClickAlert applies an exact configured button only to the expected alert.
func (s *Session) ClickAlert(ctx context.Context, label, expectedText string) error {
	alert, err := s.Alert(ctx)
	if err != nil {
		return err
	}
	if alert == nil || expectedText == "" || alert.Text != expectedText || label == "" {
		return errors.New("the expected iOS alert is not visible")
	}
	matches := 0
	for _, button := range alert.Buttons {
		if button == label {
			matches++
		}
	}
	if matches != 1 {
		return errors.New("the expected iOS alert button is not unique")
	}
	if kind := protocol.HumanPromptKind("", alert.Text, alert.Buttons); kind != "" {
		return &protocol.HumanChallenge{Kind: kind}
	}
	_, err = s.command(ctx, http.MethodPost, "/alert/accept", map[string]string{"name": label})
	return err
}

type element struct {
	ID     string `json:"element-6066-11e4-a52e-4f735466cecf"`
	Legacy string `json:"ELEMENT"`
}

func (e element) id() (string, error) {
	value := first(e.ID, e.Legacy)
	if !resourcePattern.MatchString(value) {
		return "", errors.New("WDA returned an invalid element ID")
	}
	return value, nil
}

func locator(using, value string) (map[string]string, error) {
	switch using {
	case "-ios predicate string":
		using = "predicate string"
	case "-ios class chain":
		using = "class chain"
	case "id", "accessibility id", "class name", "xpath":
	default:
		return nil, errors.New("unsupported iOS locator strategy")
	}
	if strings.TrimSpace(value) == "" || len(value) > 4_000 {
		return nil, errors.New("invalid iOS locator value")
	}
	return map[string]string{"using": using, "value": value}, nil
}

func (s *Session) Find(ctx context.Context, using, value string) (string, error) {
	query, err := locator(using, value)
	if err != nil {
		return "", err
	}
	response, err := s.command(ctx, http.MethodPost, "/element", query)
	var commandErr *CommandError
	if errors.As(err, &commandErr) && commandErr.Code == "no such element" {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	match, err := decodeValue[element](response)
	if err != nil {
		return "", err
	}
	return match.id()
}

func (s *Session) FindUnique(ctx context.Context, using, value string) (string, error) {
	matches, err := s.FindAll(ctx, using, value)
	if err != nil || len(matches) != 1 {
		return "", err
	}
	return matches[0], nil
}

func (s *Session) FindAll(ctx context.Context, using, value string) ([]string, error) {
	query, err := locator(using, value)
	if err != nil {
		return nil, err
	}
	response, err := s.command(ctx, http.MethodPost, "/elements", query)
	if err != nil {
		return nil, err
	}
	matches, err := decodeValue[[]element](response)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(matches))
	for _, match := range matches {
		id, err := match.id()
		if err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func (s *Session) elementCommand(ctx context.Context, method, id, suffix string, body any) (envelope, error) {
	if !resourcePattern.MatchString(id) {
		return envelope{}, errors.New("invalid WDA element ID")
	}
	return s.command(ctx, method, "/element/"+url.PathEscape(id)+suffix, body)
}

func (s *Session) Displayed(ctx context.Context, id string) (bool, error) {
	response, err := s.elementCommand(ctx, http.MethodGet, id, "/displayed", nil)
	if err != nil {
		return false, err
	}
	return decodeValue[bool](response)
}

func (s *Session) Text(ctx context.Context, id string) (string, error) {
	response, err := s.elementCommand(ctx, http.MethodGet, id, "/text", nil)
	if err != nil {
		return "", err
	}
	return decodeValue[string](response)
}

func (s *Session) TypeText(ctx context.Context, id, text string) error {
	foreground, err := s.Foreground(ctx)
	if err != nil {
		return err
	}
	if foreground != s.appID {
		return ErrAppNotForeground
	}
	reply, err := s.elementCommand(ctx, http.MethodGet, id, "/name", nil)
	if err != nil {
		return err
	}
	kind, err := decodeValue[string](reply)
	if err != nil {
		return err
	}
	switch strings.TrimPrefix(kind, "XCUIElementType") {
	case "TextField", "TextView", "SearchField", "StaticText", "Other":
	default:
		return errors.New("target is not a public text field or editor")
	}
	_, err = s.elementCommand(ctx, http.MethodPost, id, "/value", map[string]string{"text": text})
	return err
}

func (s *Session) Tap(ctx context.Context, id string) error {
	foreground, err := s.Foreground(ctx)
	if err != nil {
		return err
	}
	if foreground != s.appID {
		return ErrAppNotForeground
	}
	_, err = s.elementCommand(ctx, http.MethodPost, id, "/click", map[string]any{})
	return err
}

func (s *Session) Screenshot(ctx context.Context) (string, error) {
	if _, err := s.command(ctx, http.MethodPost, "/appium/settings",
		map[string]any{"settings": map[string]int{"screenshotQuality": 0}}); err != nil {
		return "", err
	}
	response, err := s.command(ctx, http.MethodGet, "/screenshot", nil)
	if err != nil {
		return "", err
	}
	value, err := decodeValue[string](response)
	if err != nil || len(value) == 0 || len(value) > screenshotLimit || strings.ContainsAny(value, "\r\n") {
		return "", errors.New("WDA returned an unusable screenshot")
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || !bytes.HasPrefix(decoded, []byte("\x89PNG\r\n\x1a\n")) {
		return "", errors.New("WDA returned an invalid screenshot")
	}
	return value, nil
}

// Native source is checked locally for public page labels during a handoff.
func (s *Session) HandoffSource(ctx context.Context) (string, error) {
	reply, err := s.command(ctx, http.MethodGet, "/source?format=xml", nil)
	if err != nil {
		return "", err
	}
	return decodeValue[string](reply)
}
