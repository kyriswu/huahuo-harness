package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReopenPendingBindingUsesSamePageAndWaitsForReceipt(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "config.json")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/harness/v1/runner/identity" {
			t.Errorf("reopen unexpectedly started enrollment: %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]string{"nodeId": "test-mac"})
	}))
	defer srv.Close()
	lock, err := lockBinding(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	p := pendingBinding{srv.URL, testEnrollment, time.Now().Add(time.Minute).UnixMilli()}
	if err = json.NewEncoder(lock).Encode(p); err != nil {
		t.Fatal(err)
	}
	if _, ok := activeBinding(cfgPath, "https://other.example"); ok {
		t.Fatal("wrong cloud")
	}
	count := 0
	if err := connectRunner(t.Context(), srv.URL, cfgPath, "Test Mac", func(page string) error {
		count++
		if page != p.page() {
			t.Fatalf("wrong confirmation page %q", page)
		}
		if err := saveBinding(cfgPath, srv.URL, "test-mac", strings.Repeat("a", 64)); err != nil {
			t.Fatal(err)
		}
		return lock.Close()
	}, func(string) {}, time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("opened %d pages", count)
	}
	if _, ok := activeBinding(cfgPath, srv.URL); ok {
		t.Fatal("stale lock contents treated as active")
	}
}

func TestPendingRecordIsClearedByNextHolder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path+".lock", []byte("old request"), 0600); err != nil {
		t.Fatal(err)
	}
	lock, err := lockBinding(path)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if data, err := os.ReadFile(path + ".lock"); err != nil || len(data) > 0 {
		t.Fatal("previous request still visible")
	}
}
