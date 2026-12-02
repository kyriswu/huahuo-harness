package android

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPendingHelperOwnerSurvivesRestartAndStaysScoped(t *testing.T) {
	for _, storage := range []string{"memory", "disk"} {
		t.Run(storage, func(t *testing.T) {
			durable := storage == "disk"
			opts := Options{NodeID: "test-node"}
			if durable {
				opts.ReconnectStatePath = filepath.Join(t.TempDir(), "wireless.json")
			}
			opts.SetHelperIdentity("test-credential")
			driver := New(opts)
			a := &Session{driver: driver, hardwareHash: hardwareDigest("phone-a")}
			b := &Session{driver: driver, hardwareHash: hardwareDigest("phone-b")}
			owner := a.helperOwner(appID, "original")
			later := a.helperOwner(appID, "new")
			if err := a.trackHelperOwner(owner); err != nil {
				t.Fatal(err)
			}
			if err := a.trackHelperOwner(owner); err != nil {
				t.Fatal(err)
			}
			if err := a.trackHelperOwner(later); err == nil {
				t.Fatal("lost old pending receipt")
			}
			if err := a.clearHelperOwner(later); err != nil {
				t.Fatal(err)
			}
			if durable {
				a.driver = New(opts)
			}
			if got, err := a.pendingHelperOwner(); got != owner || err != nil {
				t.Fatalf("lost receipt: %q, %v", got, err)
			}
			if got, err := b.pendingHelperOwner(); got != "" || err != nil {
				t.Fatalf("receipt from another phone: %q, %v", got, err)
			}
			if err := a.clearHelperOwner(owner); err != nil {
				t.Fatal(err)
			}
			if err := a.trackHelperOwner(later); err != nil {
				t.Fatal(err)
			}
			if err := a.clearHelperOwner(owner); err != nil {
				t.Fatal(err)
			}
			if got, err := a.pendingHelperOwner(); got != later || err != nil {
				t.Fatalf("late close removed replacement: %q, %v", got, err)
			}
		})
	}
}

func TestInvalidPendingHelperReceiptCannotAuthorizeOrBeOverwritten(t *testing.T) {
	dir := t.TempDir()
	opts := Options{NodeID: "node", ReconnectStatePath: filepath.Join(dir, "wireless.json")}
	opts.SetHelperIdentity("private fixture credential")
	s := &Session{driver: New(opts), hardwareHash: hardwareDigest("phone")}
	owner := s.helperOwner(appID, "job")
	if err := s.trackHelperOwner(owner); err != nil {
		t.Fatal(err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 {
		t.Fatalf("expected one receipt, got %v %v", files, err)
	}
	path := filepath.Join(dir, files[0].Name())
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("receipt permissions: %v %v", info, err)
	}
	data, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(data), "private fixture") || !strings.Contains(string(data), owner) {
		t.Fatal("unexpected receipt format")
	}
	data = []byte(strings.Replace(string(data), owner, hardwareDigest("other"), 1))
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := s.pendingHelperOwner(); err == nil || got != "" {
		t.Fatalf("accepted corrupt receipt: %q %v", got, err)
	}
	if err := s.trackHelperOwner(owner); err == nil {
		t.Fatal("overwrote corrupt receipt")
	}
	if err := s.clearHelperOwner(owner); err == nil {
		t.Fatal("cleared corrupt receipt")
	}
}
