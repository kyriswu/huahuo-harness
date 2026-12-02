package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testSupervisor(t *testing.T, script string) *supervisor {
	t.Helper()
	dir := t.TempDir()
	s := &supervisor{configPath: filepath.Join(dir, "config.json"), path: filepath.Join(dir, "worker")}
	if err := saveConfig(s.configPath, runnerConfig{NodeID: "local-test", CloudURL: "http://127.0.0.1", Token: strings.Repeat("x", 32)}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.path, []byte("#!/bin/sh\n"+script+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.stop() })
	return s
}

func waitForRunnerState(t *testing.T, s *supervisor, state string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if got := s.status(); got.State == state {
			return
		} else if time.Now().After(deadline) {
			t.Fatalf("expected %s, got %+v", state, got)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func crashWorker(t *testing.T, s *supervisor) int {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.current.cmd.Process
	if err := p.Kill(); err != nil {
		t.Fatal(err)
	}
	return p.Pid
}

func TestWorkerRestartsAfterCrashAndStopCancelsPendingRetry(t *testing.T) {
	t.Parallel()
	s := testSupervisor(t, "exec /bin/sleep 120")
	if err := s.start(); err != nil {
		t.Fatal(err)
	}
	firstPID := crashWorker(t, s)
	waitForRunnerState(t, s, "restarting", time.Second)
	ui, err := newLocalUI(s)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "wails://localhost/local/runner-status", nil)
	req.Header.Set("X-Harness-Local", ui.key)
	out := httptest.NewRecorder()
	ui.ServeHTTP(out, req)
	if out.Code != http.StatusOK || !strings.Contains(out.Body.String(), `"state":"restarting"`) || !strings.Contains(out.Body.String(), `"running":false`) {
		t.Fatalf("client saw the wrong restart state: %d %s", out.Code, out.Body.String())
	}
	if _, err := s.configure(settingsInput{}); err == nil {
		t.Fatal("changed settings during restart")
	}
	if err := s.start(); err != nil {
		t.Fatal(err)
	}
	waitForRunnerState(t, s, "running", 3*time.Second)
	if nextPID := crashWorker(t, s); nextPID == firstPID {
		t.Fatal("expected a replacement worker")
	}
	waitForRunnerState(t, s, "restarting", time.Second)
	s.stop()
	if status := s.status(); status.State != "stopped" || status.Failure != "" {
		t.Fatalf("stop during retry: %+v", status)
	}
	time.Sleep(3200 * time.Millisecond)
	if s.status().State != "stopped" {
		t.Fatal("a canceled retry restarted the worker")
	}
	if err := s.start(); err != nil {
		t.Fatal(err)
	}
	waitForRunnerState(t, s, "running", time.Second)
	s.stop()
}

func TestRepeatedImmediateExitsStopAndManualStartRecovers(t *testing.T) {
	t.Parallel()
	s := testSupervisor(t, `printf 'x' >> "$0.attempts"; exit 1`)
	exhausted := make(chan struct{}, 4)
	s.onExit = func() { exhausted <- struct{}{} }
	if err := s.start(); err != nil {
		t.Fatal(err)
	}
	waitForRunnerState(t, s, "stopped", 23*time.Second)
	select {
	case <-exhausted:
	case <-time.After(time.Second):
		t.Fatal("no terminal failure notification")
	}
	if len(exhausted) != 0 || s.status().Failure == "" {
		t.Fatalf("unexpected final state: %+v, extra notifications %d", s.status(), len(exhausted))
	}
	raw, err := os.ReadFile(s.path + ".attempts")
	if err != nil || string(raw) != "xxxx" {
		t.Fatalf("worker start attempts %q: %v", raw, err)
	}
	if err = os.WriteFile(s.path, []byte("#!/bin/sh\nexec /bin/sleep 120\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.start(); err != nil || s.status().Failure != "" {
		t.Fatalf("manual restart failed: %v, %+v", err, s.status())
	}
}
