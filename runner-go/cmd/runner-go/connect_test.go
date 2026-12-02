package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testEnrollment = "c50bc7c7-35db-40d2-b8e7-cb8b8c1c0d72"

func TestVisionRecoveryDefaultsToSharedTest(t *testing.T) {
	for _, tc := range []struct {
		name, raw string
		enabled   bool
	}{
		{"shared test", `{"cloudUrl":"https://harness.hzkeyouxiang.cn/"}`, true},
		{"local", `{}`, false},
		{"another server", `{"cloudUrl":"https://qa.example.test"}`, false},
		{"explicit opt-out", `{"cloudUrl":"https://harness.hzkeyouxiang.cn","visionRecovery":false}`, false},
		{"explicit opt-in", `{"cloudUrl":"https://qa.example.test","visionRecovery":true}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(tc.raw), 0600); err != nil {
				t.Fatal(err)
			}
			cfg, err := readConfig(path)
			if err != nil || cfg.visionRecoveryEnabled() != tc.enabled {
				t.Fatalf("effective vision recovery should be %t, config error %v", tc.enabled, err)
			}
		})
	}
}

func TestConnectOpensTeamApprovalOnceThenReusesLocalBinding(t *testing.T) {
	path := filepath.Join(t.TempDir(), "runner", "config.json")
	var approved atomic.Bool
	var requests atomic.Int32
	var identities atomic.Int32
	token := strings.Repeat("t", 48)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/harness/v1/runner/enroll/start":
			if r.Method != "POST" {
				t.Error("enrollment must use POST")
			}
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if len(body) != 2 || body["name"] != "Test Mac" || len(body["installationSecret"]) != 64 {
				t.Error("unexpected enrollment body")
			}
			requests.Add(1)
			if approved.Load() {
				json.NewEncoder(w).Encode(enrollmentReply{Status: "approved", NodeID: "mac-test", Token: token})
			} else {
				json.NewEncoder(w).Encode(enrollmentReply{Status: "pending", RequestID: testEnrollment, ExpiresAt: time.Now().Add(time.Minute).UnixMilli()})
			}
		case "/api/harness/v1/runner/identity":
			if r.Header.Get("Authorization") != "Bearer "+token {
				w.WriteHeader(401)
				return
			}
			identities.Add(1)
			json.NewEncoder(w).Encode(map[string]string{"nodeId": "mac-test"})
		default:
			t.Error("unexpected request path")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	openCount := 0
	open := func(page string) error {
		if page != srv.URL+"/admin?runnerEnrollment="+testEnrollment {
			t.Error("browser must receive only this site's approval URL")
		}
		openCount++
		// While approval is pending, another entry point must not open a second page.
		if err := connectRunner(t.Context(), srv.URL, path, "Test Mac", func(string) error { t.Error("duplicate browser"); return nil }, func(string) {}, time.Millisecond); err == nil {
			t.Error("simultaneous connect falsely reported completion")
		}
		approved.Store(true)
		return nil
	}
	var messages []string
	for range 2 {
		if err := connectRunner(t.Context(), srv.URL, path, "Test Mac", open, func(s string) { messages = append(messages, s) }, time.Millisecond); err != nil {
			t.Fatal(err)
		}
	}
	if requests.Load() != 2 || identities.Load() != 2 || openCount != 1 {
		t.Errorf("unexpected requests/open counts: %d %d %d", requests.Load(), identities.Load(), openCount)
	}
	if strings.Contains(strings.Join(messages, " "), token) || !strings.Contains(messages[0], testEnrollment[:8]) {
		t.Error("invalid confirmation message")
	}
	cfg, err := readConfig(path)
	if err != nil || cfg.CloudURL != srv.URL || cfg.NodeID != "mac-test" || cfg.Token != token {
		t.Fatal("binding not saved")
	}
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("credentials sent to wrong team") }))
	defer other.Close()
	if err := connectRunner(t.Context(), other.URL, path, "Test Mac", open, func(string) {}, time.Millisecond); err == nil {
		t.Fatal("different cloud replaced existing binding")
	}
}

func TestInterruptedConnectUsesSamePrivateKeyForSameInstallAndSite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	keys := make(chan string, 2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		keys <- body["installationSecret"]
		json.NewEncoder(w).Encode(enrollmentReply{Status: "pending", RequestID: testEnrollment, ExpiresAt: time.Now().Add(time.Minute).UnixMilli()})
	}))
	defer srv.Close()
	for range 2 {
		ctx, cancel := context.WithCancel(t.Context())
		err := connectRunner(ctx, srv.URL, path, "test", func(string) error { cancel(); return nil }, func(string) {}, time.Minute)
		cancel()
		if err == nil {
			t.Fatal("cancelled approval created binding")
		}
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("pending enrollment wrote a runner configuration")
	}
	second, err := enrollmentSecret(filepath.Join(t.TempDir(), "config.json"), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	otherTeam, err := enrollmentSecret(path, "https://other.example")
	if err != nil {
		t.Fatal(err)
	}
	if len(keys) != 2 {
		t.Fatal("expected two attempts")
	}
	first := <-keys
	if first != <-keys || len(first) != 64 || first == second || first == otherTeam {
		t.Fatal("installation or site isolation failed")
	}
	files, err := filepath.Glob(path + ".install-*")
	if err != nil || len(files) != 2 {
		t.Fatal("expected one private key per site")
	}
	for _, f := range files {
		st, err := os.Stat(f)
		if err != nil || st.Mode().Perm() != 0600 {
			t.Fatal("non-private enrollment credential")
		}
	}
}

func TestTokenBindingPreservesLocalSettingsAndConnectReusesIt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(`{"adbPath":"/custom/adb"}`), 0600); err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("n", 48)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/harness/v1/runner/identity" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("expected only an authenticated identity check")
			w.WriteHeader(401)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"nodeId": "legacy-mac"})
	}))
	defer srv.Close()
	if err := bindNode([]string{"--config", path, "--cloud", srv.URL + "/admin"}, strings.NewReader(token+"\n")); err != nil {
		t.Fatal(err)
	}
	if err := connectRunner(t.Context(), srv.URL, path, "test", func(string) error { t.Fatal("opened duplicate confirmation"); return nil }, func(string) {}, time.Millisecond); err != nil {
		t.Fatal(err)
	}
	cfg, err := readConfig(path)
	if err != nil || cfg.ADBPath != "/custom/adb" || cfg.NodeID != "legacy-mac" {
		t.Fatal("lost existing tools or node")
	}
	if err := saveBinding(path, srv.URL, "other-node", token); err == nil {
		t.Error("replaced another binding")
	}
}

func TestBindingOriginCanonicalizesTheSameSite(t *testing.T) {
	for input, expected := range map[string]string{
		"https://HARNESS.Example:443/admin": "https://harness.example",
		"https://harness.example:444":       "https://harness.example:444",
		"http://[::1]:80/":                  "http://[::1]",
		"http://[::1]:4111":                 "http://[::1]:4111",
	} {
		if actual, err := bindingOrigin(input); err != nil || actual != expected {
			t.Errorf("bindingOrigin(%q) = %q, %v", input, actual, err)
		}
	}
}

func TestInvalidCredentialRequiresTeamConfirmationAndPreservesConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	oldToken, newToken := strings.Repeat("o", 48), strings.Repeat("n", 48)
	var confirmed atomic.Bool
	identityAttempts := 0
	var source string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/harness/v1/runner/identity":
			if r.Header.Get("Authorization") == "Bearer "+oldToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			identityAttempts++
			if identityAttempts <= 3 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			if identityAttempts == 4 {
				w.Write([]byte(`{"nodeId":`))
				return
			}
			json.NewEncoder(w).Encode(map[string]string{"nodeId": "replacement"})
		case "/api/harness/v1/runner/enroll/start":
			var p map[string]string
			if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
				t.Error(err)
			}
			if len(p["reconfirmFrom"]) != 64 || source != "" && source != p["reconfirmFrom"] {
				t.Error("missing stable reauthorization marker")
			}
			source = p["reconfirmFrom"]
			if !confirmed.Load() {
				json.NewEncoder(w).Encode(enrollmentReply{Status: "pending", RequestID: testEnrollment, ExpiresAt: time.Now().Add(time.Minute).UnixMilli()})
				return
			}
			json.NewEncoder(w).Encode(enrollmentReply{Status: "approved", Token: newToken, NodeID: "replacement"})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	original, _ := json.Marshal(map[string]string{"cloudUrl": srv.URL, "token": oldToken, "nodeId": "legacy", "adbPath": "/custom/adb"})
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	opens := 0
	err := connectRunner(t.Context(), srv.URL, path, "test", func(string) error {
		opens++
		b, err := os.ReadFile(path)
		if err != nil || string(b) != string(original) {
			t.Error("old settings overwritten before approval")
		}
		confirmed.Store(true)
		return nil
	}, func(string) {}, time.Millisecond)
	if err != nil || opens != 1 || identityAttempts != 5 {
		t.Fatalf("err=%v opens=%d identityAttempts=%d", err, opens, identityAttempts)
	}
	cfg, err := readConfig(path)
	if err != nil || cfg.Token != newToken || cfg.NodeID != "replacement" || cfg.ADBPath != "/custom/adb" {
		t.Fatal("recovery failed to preserve settings")
	}
}

func TestExistingBindingOutageNeverStartsNewEnrollment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.URL.Path != "/api/harness/v1/runner/identity" {
			t.Error(r.URL.Path)
		}
		w.WriteHeader(503)
	}))
	defer srv.Close()
	token := strings.Repeat("s", 48)
	if err := saveBinding(path, srv.URL, "existing", token); err != nil {
		t.Fatal(err)
	}
	err := connectRunner(t.Context(), srv.URL, path, "test", func(string) error { t.Fatal("unexpected approval"); return nil }, func(string) {}, time.Millisecond)
	if !errors.Is(err, errBindingUnavailable) || hits != 3 {
		t.Fatalf("err=%v, hits=%d", err, hits)
	}
	cfg, err := readConfig(path)
	if err != nil || cfg.Token != token {
		t.Fatal("lost previous binding")
	}
}

func TestAlreadyApprovedIdentityCheckStopsAtCommandDeadline(t *testing.T) {
	var probes atomic.Int32
	token := strings.Repeat("t", 48)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/harness/v1/runner/enroll/start":
			json.NewEncoder(w).Encode(enrollmentReply{Status: "approved", NodeID: "mac-test", Token: token})
		case "/api/harness/v1/runner/identity":
			probes.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	path := filepath.Join(t.TempDir(), "config.json")
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	err := connectRunner(ctx, srv.URL, path, "Mac", func(string) error { t.Fatal("unexpected browser"); return nil }, func(string) {}, 3*time.Millisecond)
	if !errors.Is(err, errBindingUnavailable) || !errors.Is(ctx.Err(), context.DeadlineExceeded) || probes.Load() < 1 {
		t.Fatalf("err=%v ctx=%v probes=%d", err, ctx.Err(), probes.Load())
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("saved unverified credentials: %v", err)
	}
}
