package ios

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const fixtureChannel = "abcdabcdabcdabcdabcdabcdabcdabcd"

type memoryWDAContainer struct {
	active   string
	response string
	files    map[string][]byte
	commits  []string
	closed   atomic.Bool
}

func (c *memoryWDAContainer) read(path string, limit int) ([]byte, error) {
	if path == wdaContainerRoot+"active.json" {
		if c.active == "" {
			return nil, fs.ErrNotExist
		}
		return []byte(c.active), nil
	}
	data, ok := c.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return data, nil
}
func (c *memoryWDAContainer) write(path string, data []byte) error {
	if c.files == nil {
		c.files = map[string][]byte{}
	}
	c.files[path] = data
	return nil
}
func (c *memoryWDAContainer) rename(from, to string) error {
	c.commits = append(c.commits, to)
	c.files[to] = c.files[from]
	delete(c.files, from)
	if c.response != "" {
		c.files[strings.TrimSuffix(to, ".request")+".response"] = []byte(c.response)
	}
	return nil
}
func (c *memoryWDAContainer) remove(path string) { delete(c.files, path) }
func (c *memoryWDAContainer) close()             { c.closed.Store(true) }
func memoryChannel() *memoryWDAContainer {
	return &memoryWDAContainer{active: `{"version":1,"channel":"` + fixtureChannel + `"}`, response: `{"status":200,"body":{"sessionId":"s","value":true}}`}
}

func TestPairedWDARequestUsesOneAtomicCommitAndFullWDAEnvelope(t *testing.T) {
	c := memoryChannel()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1:8100/session/s/element/e/click", strings.NewReader(`{}`))
	res, err := pairedWDARequest(ctx, c, req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	v, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || string(v) != `{"sessionId":"s","value":true}` {
		t.Fatalf("bad WDA result %d %s", res.StatusCode, v)
	}
	pattern := regexp.MustCompile("^" + wdaContainerRoot + fixtureChannel + "/[0-9a-f]{32}\\.request$")
	if len(c.commits) != 1 || !pattern.MatchString(c.commits[0]) || len(c.files) != 1 {
		t.Fatalf("unconsumed files or repeat dispatch %v %d", c.commits, len(c.files))
	}
	var sent struct {
		Method, Path string
		Body         json.RawMessage
		ExpiresAtMs  int64
	}
	deadline, _ := ctx.Deadline()
	if json.Unmarshal(c.files[c.commits[0]], &sent) != nil || sent.Method != "POST" || sent.Path != req.URL.Path || string(sent.Body) != "{}" || sent.ExpiresAtMs != deadline.UnixMilli() {
		t.Fatalf("wrong request envelope %v", sent)
	}
}

func TestPairedWDARequestRejectsUnpublishedOrMalformedChannel(t *testing.T) {
	for _, active := range []string{"", `{"version":1,"channel":"../../Documents"}`, `{"version":2,"channel":"` + fixtureChannel + `"}`} {
		c := &memoryWDAContainer{active: active}
		req, _ := http.NewRequestWithContext(t.Context(), "GET", "http://127.0.0.1:8100/status", nil)
		if _, err := pairedWDARequest(req.Context(), c, req); !errors.Is(err, ErrWDABridgeMissing) || len(c.commits) > 0 {
			t.Fatalf("unsafe channel was accepted %s %v", active, err)
		}
	}
}

func TestPairedWDATimedOutMutationIsNeverResubmitted(t *testing.T) {
	c := memoryChannel()
	c.response = ""
	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", "http://127.0.0.1:8100/session/s/element/e/click", bytes.NewReader([]byte("{}")))
	if _, err := pairedWDARequest(ctx, c, req); !errors.Is(err, context.DeadlineExceeded) || len(c.commits) != 1 {
		t.Fatalf("lost response must be ambiguous: commits=%d err=%v", len(c.commits), err)
	}
}

func TestLegacySessionStaysOnSameWirelessRouteAndSignedApp(t *testing.T) {
	device := legacyRuntimeDevice()
	device.DebugTransport = "wireless"
	device.WDAOptions.BundleID = fixtureInstalledWDA
	p := newLegacyTransport(device)
	c := memoryChannel()
	id := uint32(13)
	p.resolve = func(_ context.Context, udid, requested string) (legacyMuxDevice, error) {
		if udid != device.UDID || requested != "wifi" {
			t.Fatalf("bad bound route %s %s", udid, requested)
		}
		return legacyMuxDevice{id, "wireless"}, nil
	}
	opens := 0
	p.open = func(_ context.Context, udid, bundle string) (wdaContainer, error) {
		opens++
		if udid != device.UDID || bundle != fixtureInstalledWDA {
			t.Fatalf("wrong signed app/phone")
		}
		return c, nil
	}
	req, _ := http.NewRequestWithContext(t.Context(), "GET", "http://127.0.0.1:8100/status", nil)
	defer p.CloseIdleConnections()
	for i := 0; i < 2; i++ {
		res, err := p.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
	}
	id++
	if _, err := p.RoundTrip(req); !errors.Is(err, ErrEndpointUnavailable) || opens != 1 || len(c.commits) != 2 {
		t.Fatalf("did not bind one persistent service or rejected stale route: %d %v", opens, err)
	}
	req.URL.Host = "192.0.2.1:8100"
	if _, err := p.RoundTrip(req); !errors.Is(err, ErrEndpointUnavailable) || len(c.commits) != 2 {
		t.Fatal("host origin must stay on verified device endpoint")
	}
}

func TestPairedWDAOnlyForwardsRunnerSourceQuery(t *testing.T) {
	device := legacyRuntimeDevice()
	device.DebugTransport = "wireless"
	device.WDAOptions.BundleID = fixtureInstalledWDA
	c := memoryChannel()
	p := newLegacyTransport(device)
	p.resolve = func(context.Context, string, string) (legacyMuxDevice, error) {
		return legacyMuxDevice{1, "wireless"}, nil
	}
	p.open = func(context.Context, string, string) (wdaContainer, error) { return c, nil }
	defer p.CloseIdleConnections()
	for _, path := range []string{"/session/s/element?format=xml", "/session/s/source?format=xml&host=elsewhere", "/session/s/source?", "/session/s/source?format=json"} {
		req, _ := http.NewRequestWithContext(t.Context(), "GET", "http://127.0.0.1:8100"+path, nil)
		if _, err := p.RoundTrip(req); !errors.Is(err, ErrEndpointUnavailable) {
			t.Fatal(path, err)
		}
	}
	req, _ := http.NewRequestWithContext(t.Context(), "GET", "http://127.0.0.1:8100/session/s/source?format=xml", nil)
	res, err := p.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if len(c.commits) != 1 || !bytes.Contains(c.files[c.commits[0]], []byte(`"path":"/session/s/source?format=xml"`)) {
		t.Fatal("Runner source query did not reach WDA unchanged")
	}
}

func TestReadDeadlineKeepsHealthyWirelessContainerAndDoesNotRetry(t *testing.T) {
	device := legacyRuntimeDevice()
	device.DebugTransport = "wireless"
	device.WDAOptions.BundleID = fixtureInstalledWDA
	p := newLegacyTransport(device)
	c := memoryChannel()
	p.resolve = func(context.Context, string, string) (legacyMuxDevice, error) {
		return legacyMuxDevice{9, "wireless"}, nil
	}
	opens := 0
	p.open = func(context.Context, string, string) (wdaContainer, error) { opens++; return c, nil }
	defer p.CloseIdleConnections()
	request := func(ctx context.Context, path string) error {
		req, _ := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:8100"+path, nil)
		res, err := p.RoundTrip(req)
		if res != nil {
			res.Body.Close()
		}
		return err
	}
	if err := request(t.Context(), "/status"); err != nil {
		t.Fatal(err)
	}
	c.response = ""
	// A screen sample overlapping active case traffic must not take the
	// command channel, even if it currently happens to be between HTTP calls.
	poll, stop := context.WithTimeout(context.WithValue(t.Context(), screenPollKey{}, true), 700*time.Millisecond)
	defer stop()
	if err := request(poll, "/session/s/wda/locked"); !errors.Is(err, context.DeadlineExceeded) || len(c.commits) != 1 {
		t.Fatalf("busy heartbeat dispatched: %v", err)
	}
	// A legitimate sample taken while idle may run out of its own budget.
	p.lastBusiness = time.Now().Add(-3 * time.Second)
	short, stopShort := context.WithTimeout(poll, 100*time.Millisecond)
	defer stopShort()
	if err := request(short, "/session/s/wda/locked"); !errors.Is(err, context.DeadlineExceeded) || len(c.commits) != 2 || c.closed.Load() {
		t.Fatalf("expired heartbeat closed the WDA container: %v", err)
	}
	c.response = `{"status":200,"body":{"value":true}}`
	if err := request(t.Context(), "/session/s/element/e/displayed"); err != nil || opens != 1 || len(c.commits) != 3 {
		t.Fatalf("business read lost healthy channel after heartbeat: opens=%d %v", opens, err)
	}
}

func TestScreenSampleNeverWaitsForBusyTransport(t *testing.T) {
	device := legacyRuntimeDevice()
	device.DebugTransport = "wireless"
	p := newLegacyTransport(device)
	p.gate <- struct{}{}
	defer func() { <-p.gate }()
	ctx, stop := context.WithTimeout(context.WithValue(t.Context(), screenPollKey{}, true), time.Second)
	defer stop()
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:8100/session/s/wda/locked", nil)
	if _, err := p.RoundTrip(req); !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		t.Fatalf("heartbeat waited for the live case: %v", err)
	}
}
