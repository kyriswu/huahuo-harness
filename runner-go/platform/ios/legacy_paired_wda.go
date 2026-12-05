package ios

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Each WDA process publishes a fresh channel in its own private app container.
// Apple authenticates the paired Mac and selects the requested bundle before
// granting access. There is no WDA listener on a LAN address.
const wdaContainerRoot = "Library/Caches/HarnessWDA/"
const pairedRequestLimit = 1 << 20

var wdaChannelID = regexp.MustCompile("^[0-9a-f]{32}$")
var errButtonCropUnsupported = errors.New("paired WDA does not support element-local button taps")
var wdaSourceRoute = regexp.MustCompile(`^/session/[A-Za-z0-9_.:-]{1,128}/source$`)
var errAFCIOTimeout = fmt.Errorf("配对文件服务未在规定时间内响应：%w", context.DeadlineExceeded)
var ErrWDABridgeMissing = errors.New("尚未找到签名测试助手的 Wi-Fi 通道。请核对该助手已启动，并使用支持配对读窗的签名版本")

type wdaContainer interface {
	read(path string, limit int) ([]byte, error)
	write(path string, data []byte) error
	rename(from, to string) error
	remove(path string)
	close()
}

// MobileDevice's pairing handshake has no cancellation API. Let the caller
// honor its deadline, and close a late result before it can dispatch a request.
// Serialize native handshakes per iPhone even across short-lived probes.
var openingContainers sync.Map

func openWDAContainer(ctx context.Context, udid, bundle string) (wdaContainer, error) {
	done := make(chan struct{})
	for {
		actual, loaded := openingContainers.LoadOrStore(udid, done)
		if !loaded {
			break
		}
		select {
		case <-actual.(chan struct{}):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	type result struct {
		container wdaContainer
		err       error
	}
	ready := make(chan result)
	go func() {
		defer func() { openingContainers.Delete(udid); close(done) }()
		if ctx.Err() != nil {
			return
		}
		container, err := openNativeWDAContainer(udid, bundle)
		select {
		case ready <- result{container, err}:
		case <-ctx.Done():
			if container != nil {
				container.close()
			}
		}
	}()
	select {
	case r := <-ready:
		return r.container, r.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type pairedWDATransport struct {
	device        Device
	requested     string
	usb           *http.Transport
	resolve       func(context.Context, string, string) (legacyMuxDevice, error)
	open          func(context.Context, string, string) (wdaContainer, error)
	gate          chan struct{}
	bound         legacyMuxDevice
	container     wdaContainer
	idle          *time.Timer
	missingMarker atomic.Bool
	lastBusiness  time.Time // protected by gate
}

func newLegacyTransport(device Device) *pairedWDATransport {
	requested := device.windowTransport
	if requested == "" {
		switch device.DebugTransport {
		case "usb":
			requested = "wired"
		case "wireless":
			requested = "wifi"
		default:
			requested = "current"
		}
	}
	wired := device
	wired.windowTransport = "wired"
	return &pairedWDATransport{device: device, requested: requested, usb: legacyHTTPTransport(wired), resolve: legacyMuxRoute, open: openWDAContainer, gate: make(chan struct{}, 1)}
}

func (p *pairedWDATransport) RoundTrip(r *http.Request) (*http.Response, error) {
	sourceQuery := r.Method == http.MethodGet && wdaSourceRoute.MatchString(r.URL.EscapedPath()) && r.URL.RawQuery == "format=xml"
	if r.URL.Scheme != "http" || r.URL.Host != "127.0.0.1:8100" || r.URL.User != nil || r.URL.Fragment != "" || r.URL.ForceQuery || r.URL.RawQuery != "" && !sourceQuery {
		return nil, ErrEndpointUnavailable
	}
	ctx := r.Context()
	background, _ := ctx.Value(screenPollKey{}).(bool)
	if background {
		// A heartbeat may sample an idle session. Never queue behind an App
		// command, start a cold paired handshake, or take a busy Wi-Fi channel.
		select {
		case p.gate <- struct{}{}:
		default:
			return nil, context.DeadlineExceeded
		}
	} else {
		select {
		case p.gate <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	defer func() { <-p.gate }()
	if background && (p.bound.kind == "wireless" || p.requested == "wifi") {
		deadline, bounded := ctx.Deadline()
		if p.container == nil || !bounded || time.Since(p.lastBusiness) < time.Until(deadline) {
			return nil, context.DeadlineExceeded
		}
	}
	if !background {
		defer func() { p.lastBusiness = time.Now() }()
	}
	route, err := p.resolve(ctx, p.device.UDID, p.requested)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || p.bound.id != 0 && p.bound != route {
		return nil, errors.Join(ErrEndpointUnavailable, err)
	}
	p.bound = route
	p.missingMarker.Store(false)
	if route.kind == "usb" {
		return p.usb.RoundTrip(r)
	}
	if route.kind != "wireless" || !bundlePattern.MatchString(p.device.WDAOptions.BundleID) {
		return nil, ErrEndpointUnavailable
	}
	if p.idle != nil {
		p.idle.Stop()
	}
	if p.container == nil {
		p.container, err = p.open(ctx, p.device.UDID, p.device.WDAOptions.BundleID)
		if err != nil {
			return nil, err
		}
	}
	res, err := pairedWDARequest(ctx, p.container, r)
	p.missingMarker.Store(errors.Is(err, ErrWDABridgeMissing))
	// An expired caller (especially a short lock-state poll) abandons only
	// its own response file. The persistent Apple service is still framed and
	// the next request has a different ID. A native I/O error invalidates it.
	if errors.Is(err, ErrEndpointUnavailable) || errors.Is(err, errAFCIOTimeout) {
		p.closeContainer()
	} else {
		// Ordinary sessions and short-lived readiness checks share no global
		// sockets. Release the paired service after the last request.
		var timer *time.Timer
		timer = time.AfterFunc(12*time.Second, func() {
			p.gate <- struct{}{}
			defer func() { <-p.gate }()
			if p.idle == timer {
				p.closeContainer()
			}
		})
		p.idle = timer
	}
	return res, err
}

func (p *pairedWDATransport) closeContainer() {
	if p.container != nil {
		p.container.close()
		p.container = nil
	}
	p.idle = nil
}

func pairedWDARequest(ctx context.Context, c wdaContainer, r *http.Request) (*http.Response, error) {
	var body json.RawMessage
	if r.Body != nil {
		defer r.Body.Close()
		data, err := io.ReadAll(io.LimitReader(r.Body, pairedRequestLimit+1))
		if err != nil {
			return nil, err
		}
		if len(data) > pairedRequestLimit || !json.Valid(data) {
			return nil, errors.New("invalid WDA request body")
		}
		body = data
	}
	raw, err := c.read(wdaContainerRoot+"active.json", 256)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrWDABridgeMissing
	}
	if err != nil {
		return nil, err
	}
	var channel struct {
		Version       int
		Channel       string
		ButtonCropTap bool
	}
	if json.Unmarshal(raw, &channel) != nil || channel.Version != 1 || !wdaChannelID.MatchString(channel.Channel) {
		return nil, ErrWDABridgeMissing
	}
	// An older paired helper silently drops unknown routes. Query capability
	// before committing the optional element screenshot or an offset gesture.
	if !channel.ButtonCropTap && (strings.Contains(r.URL.Path, "/element/") && (strings.HasSuffix(r.URL.Path, "/screenshot") || strings.HasSuffix(r.URL.Path, "/tap"))) {
		return nil, errButtonCropUnsupported
	}
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) > 12*time.Second {
		deadline = time.Now().Add(12 * time.Second)
	}
	ctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	var id [16]byte
	rand.Read(id[:])
	base := wdaContainerRoot + channel.Channel + "/" + hex.EncodeToString(id[:])
	payload, err := json.Marshal(struct {
		Method      string          `json:"method"`
		Path        string          `json:"path"`
		Body        json.RawMessage `json:"body"`
		ExpiresAtMs int64           `json:"expiresAtMs"`
	}{r.Method, r.URL.RequestURI(), body, deadline.UnixMilli()})
	if err != nil {
		return nil, err
	}
	if len(payload) > pairedRequestLimit {
		return nil, errors.New("paired WDA request exceeds size limit")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	tmp := base + ".tmp"
	if err := c.write(tmp, payload); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		c.remove(tmp)
		return nil, err
	}
	// The rename commits this request exactly once. A lost acknowledgement,
	// cancellation or missing response must never replay a tap or text entry.
	if err := c.rename(tmp, base+".request"); err != nil {
		c.remove(tmp)
		return nil, err
	}
	ticker := time.NewTicker(75 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
			raw, err := c.read(base+".response", responseLimit+256)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				return nil, err
			}
			c.remove(base + ".response")
			var reply struct {
				Status int
				Reason string
				Body   json.RawMessage
			}
			if err := json.Unmarshal(raw, &reply); err != nil || reply.Status < 200 || reply.Status > 599 || len(reply.Body) == 0 {
				return nil, errors.New("invalid paired WDA response")
			}
			header := http.Header{"Content-Type": {"application/json"}}
			if reply.Status == http.StatusServiceUnavailable {
				header.Set("X-Harness-WDA-Reason", reply.Reason)
			}
			return &http.Response{StatusCode: reply.Status, Header: header, Body: io.NopCloser(bytes.NewReader(reply.Body)), Request: r}, nil
		}
	}
}

// Timer callbacks and requests take the same gate before touching the native
// AFC connection. This also lets http.Client.CloseIdleConnections release it.
func (p *pairedWDATransport) CloseIdleConnections() {
	select {
	case p.gate <- struct{}{}:
		defer func() { <-p.gate }()
	default:
		return
	}
	if p.idle != nil {
		p.idle.Stop()
	}
	p.closeContainer()
	p.usb.CloseIdleConnections()
}
