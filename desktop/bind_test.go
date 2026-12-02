package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLocalBindResolvesIdentityAndKeepsExistingConfigOnFailure(t *testing.T) {
	token := strings.Repeat("test-key-", 6)
	var rejected atomic.Bool
	cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != runnerIdentityPath || r.Method != "GET" || r.Header.Get("Authorization") != "Bearer "+token || rejected.Load() {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		io.WriteString(w, `{"nodeId":"mac-team-07"}`)
	}))
	defer cloud.Close()
	configPath := filepath.Join(t.TempDir(), "config.json")
	h, err := newLocalUI(&supervisor{configPath: configPath})
	if err != nil {
		t.Fatal(err)
	}
	post := func(url, suppliedToken string) *httptest.ResponseRecorder {
		b, _ := json.Marshal(settingsInput{CloudURL: url, Token: suppliedToken, NodeID: "user-guessed-id"})
		r := httptest.NewRequest("POST", "wails://localhost/local/bind", strings.NewReader(string(b)))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Harness-Local", h.key)
		out := httptest.NewRecorder()
		h.ServeHTTP(out, r)
		return out
	}
	response := post(cloud.URL+"/admin", token)
	if response.Code != 200 || strings.Contains(response.Body.String(), token) || !strings.Contains(response.Body.String(), `"nodeId":"mac-team-07"`) {
		t.Fatalf("unexpected bind response: %d", response.Code)
	}
	config, err := readConfig(configPath)
	if err != nil || config.CloudURL != cloud.URL || config.NodeID != "mac-team-07" || config.Token != token {
		t.Fatal("server identity not saved")
	}
	prior, _ := os.ReadFile(configPath)
	rejected.Store(true)
	if retry := post(cloud.URL, strings.Repeat("other-test-key-", 3)); retry.Code == 200 {
		t.Fatal("unverified credential stored")
	}
	var otherRequests atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { otherRequests.Add(1) }))
	defer other.Close()
	if change := post(other.URL, ""); change.Code == 200 || otherRequests.Load() != 0 {
		t.Fatal("saved token was sent to a different origin")
	}
	after, _ := os.ReadFile(configPath)
	if string(after) != string(prior) {
		t.Fatal("failed rebind altered configuration")
	}
}

func TestNodeIdentityRefusesRedirectsMalformedAndOversizedReplies(t *testing.T) {
	var forwarded atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { forwarded.Add(1) }))
	defer other.Close()
	for _, test := range []struct {
		name string
		code int
		body string
	}{
		{"redirect", 302, ""}, {"missing", 200, "{}"}, {"bad id", 200, `{"nodeId":"mac bad"}`}, {"too long", 200, strings.Repeat(" ", 2100) + `{"nodeId":"valid"}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", other.URL)
				w.WriteHeader(test.code)
				io.WriteString(w, test.body)
			}))
			defer server.Close()
			if _, err := identifyRunner(context.Background(), server.URL, strings.Repeat("k", 40)); err == nil {
				t.Fatal("accepted failed identity")
			}
		})
	}
	if forwarded.Load() != 0 {
		t.Fatal("followed cloud redirect")
	}
}
