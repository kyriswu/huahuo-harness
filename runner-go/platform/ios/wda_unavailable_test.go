package ios

import (
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestPaired503RecoveryClassification(t *testing.T) {
	for _, tc := range []struct {
		method, path, body, contains string
		retry                        bool
	}{
		{"POST", "/session", `{"status":503,"body":null}`, "未提供底层原因", true},
		{"GET", "/session/a/wda/activeAppInfo", `{"status":503,"body":null,"reason":"timeout"}`, "响应超时", true},
		{"POST", "/session/a/elements", `{"status":503,"body":{"value":{"error":"unknown error"}},"reason":"upstream-503"}`, "服务返回", true},
		{"GET", "/session/a", `{"status":503,"body":null,"reason":"private input"}`, "未提供底层原因", true},
		{"GET", "/session/a/source?format=xml", `{"status":503,"body":null,"reason":"oversize"}`, "response too large", false},
		{"POST", "/session/a/element/b/click", `{"status":503,"body":null,"reason":"timeout"}`, "HTTP 503", false},
		{"POST", "/session/a/wda/apps/launch", `{"status":503,"body":null}`, "HTTP 503", false},
		{"GET", "/session/a", `{"status":503,"body":{"value":{"error":"invalid session id"}}}`, "invalid session id", false},
		{"GET", "/status", `{"status":401,"body":null}`, "HTTP 401", false},
	} {
		c := memoryChannel()
		c.response = tc.body
		s := Session{base: "http://127.0.0.1:8100", client: &http.Client{Transport: pairedTestTransport{c}}}
		_, err := s.request(t.Context(), tc.method, tc.path, nil)
		var u *unavailableWDA
		if errors.As(err, &u) != tc.retry || err == nil || !strings.Contains(err.Error(), tc.contains) || strings.Contains(err.Error(), "private input") {
			t.Errorf("%s %s: %v", tc.method, tc.path, err)
		}
	}
}

type pairedTestTransport struct{ c *memoryWDAContainer }

func (p pairedTestTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return pairedWDARequest(r.Context(), p.c, r)
}
