package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestCheckValidatesLocalStartupWithoutRunningTheWorker(t *testing.T) {
	dir := t.TempDir()
	configPath, state := filepath.Join(dir, "config.json"), filepath.Join(dir, "state")
	deviceCall := filepath.Join(dir, "device-command-ran")
	t.Setenv("CHECK_DEVICE_CALLS", deviceCall)
	t.Setenv("HARNESS_ANDROID_OSS_ALLOWED_ORIGINS", "")
	adb := filepath.Join(dir, "adb")
	if err := os.WriteFile(adb, []byte("#!/bin/sh\ntouch \"$CHECK_DEVICE_CALLS\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := config{CloudURL: "http://127.0.0.1:1", NodeID: "test-check", Token: strings.Repeat("t", 32), StateDir: state, ADBPath: adb}
	writeConfig := func() {
		t.Helper()
		data, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(configPath, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeConfig()
	check := func() error { return execute([]string{"check", "--config", configPath}) }
	if err := execute([]string{"check"}); err == nil {
		t.Fatal("accepted an implicit configuration")
	}
	if err := check(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(deviceCall); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("check invoked the device driver: %v", err)
	}
	cfg.IOSWDA = map[string]string{
		"00008030-0000000000000001": "http://127.0.0.1:8100",
		"00008030-0000000000000002": "http://localhost:8100/",
	}
	writeConfig()
	if err := check(); err == nil || !strings.Contains(err.Error(), "同一个 WDA 地址") {
		t.Fatalf("startup check accepted conflicting device forwards: %v", err)
	}
	cfg.IOSWDA = nil
	writeConfig()
	// Simulate a different Runner still holding this exact state directory.
	lock, err := os.OpenFile(filepath.Join(state, ".runner-go.lock"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := check(); err == nil || !strings.Contains(err.Error(), "already uses") {
		t.Fatalf("expected existing worker lock, got %v", err)
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(state, "run-interrupted.json")
	if err := os.WriteFile(journal, []byte("incomplete"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := check(); err == nil || !strings.Contains(err.Error(), filepath.Base(journal)) {
		t.Fatalf("accepted an unreadable journal: %v", err)
	}
	if data, err := os.ReadFile(journal); err != nil || string(data) != "incomplete" {
		t.Fatalf("check modified a pending journal: %q %v", data, err)
	}
	cfg.Token = "invalid"
	writeConfig()
	if err := check(); err == nil || !strings.Contains(err.Error(), "credential") {
		t.Fatalf("failed to validate normal startup configuration: %v", err)
	}
}
