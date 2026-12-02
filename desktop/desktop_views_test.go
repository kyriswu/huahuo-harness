//go:build darwin && cgo

package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestDesktopViewSettingsKeepsLocalAuthorizationOverPrivateConnection(t *testing.T) {
	local, peer, err := privateViewConnection()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	remote, err := net.FileConn(peer)
	if err != nil {
		t.Fatal(err)
	}
	defer remote.Close()
	configPath := filepath.Join(t.TempDir(), "config.json")
	backend, err := newLocalUI(&supervisor{configPath: configPath})
	if err != nil {
		t.Fatal(err)
	}
	listener := &privateViewListener{conn: local, closed: make(chan struct{})}
	server := &http.Server{Handler: backend}
	defer server.Close()
	defer listener.Close()
	go func() { _ = server.Serve(listener) }()
	settings := viewSettingsHandler(remote)

	get := func(path, origin, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "wails://localhost"+path, nil)
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Harness-Local", token)
		res := httptest.NewRecorder()
		settings.ServeHTTP(res, req)
		return res
	}
	index := get("/", "", "")
	if index.Code != 200 || !strings.Contains(index.Body.String(), backend.key) {
		t.Fatal("the on-demand view could not load its local settings shell")
	}
	if code := get("/local/status", localOrigin, backend.key).Code; code != 200 {
		t.Fatalf("valid local settings request returned %d", code)
	}
	if code := get("/local/status", "https://harness.example.test", backend.key).Code; code != 403 {
		t.Fatalf("remote origin crossed the local settings boundary: %d", code)
	}
	if code := get("/local/status", localOrigin, "").Code; code != 403 {
		t.Fatalf("missing local settings token was accepted: %d", code)
	}
	input := `{"nodeId":"fixture-node","cloudUrl":"https://qa.example.test","token":"` + strings.Repeat("x", 32) + `"}`
	request := httptest.NewRequest(http.MethodPost, "wails://localhost/local/settings", strings.NewReader(input))
	request.ContentLength = 0 // WebKit supplies a body without a Content-Length header.
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Harness-Local", backend.key)
	result := httptest.NewRecorder()
	settings.ServeHTTP(result, request)
	if result.Code != http.StatusOK {
		t.Fatalf("saving the form over the window connection returned %d: %s", result.Code, result.Body.String())
	}
	config, err := readConfig(configPath)
	if err != nil || config.NodeID != "fixture-node" {
		t.Fatalf("the submitted node was not saved: %v", err)
	}
}
