package main

import (
	"bytes"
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
	"time"

	"huahuo.dev/harness/runner/cloud"
)

func TestApkPublisherConfirmsOncePerMacAndResumesUpload(t *testing.T) {
	const requestID = "a50bc7c7-35db-40d2-b8e5-cb8b8c1c0d72"
	var approved atomic.Bool
	var transient atomic.Bool
	var uploads atomic.Int32
	var keys []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.RequestURI() {
		case "/api/harness/v1/apk/publishers/start":
			var body map[string]string
			if json.NewDecoder(r.Body).Decode(&body) != nil || len(body) != 1 || body["name"] != "研发 Mac" {
				t.Error("missing computer name")
			}
			key := r.Header.Get("Authorization")
			if !strings.HasPrefix(key, "Bearer hhp_") || len(key) != 75 {
				t.Error("invalid machine publisher key")
			}
			keys = append(keys, key)
			if approved.Load() {
				if transient.CompareAndSwap(false, true) {
					w.WriteHeader(503)
					return
				}
				io.WriteString(w, `{"status":"approved"}`)
			} else {
				json.NewEncoder(w).Encode(enrollmentReply{Status: "pending", RequestID: requestID, ExpiresAt: time.Now().Add(time.Minute).UnixMilli()})
			}
		case "/api/harness/v1/apk?publish=1":
			if !approved.Load() || r.Header.Get("Authorization") != keys[0] {
				t.Error("upload not authorized")
			}
			data, _ := io.ReadAll(r.Body)
			if string(data) != "test apk" {
				t.Error("wrong file")
			}
			uploads.Add(1)
			json.NewEncoder(w).Encode(map[string]any{"build": map[string]any{"appId": "com.example.publisher", "versionName": "1.0", "versionCode": 7, "apkId": strings.Repeat("a", 64)}})
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	file := filepath.Join(dir, "release.apk")
	if err := os.WriteFile(file, []byte("test apk"), 0600); err != nil {
		t.Fatal(err)
	}
	var opened int
	path := filepath.Join(dir, "config.json.apk-publisher")
	credential := func(ctx context.Context) (string, error) {
		open := func(page string) error {
			if page != server.URL+"/admin?apkPublisher="+requestID {
				t.Error("invalid browser URL")
			}
			opened++
			approved.Store(true)
			return nil
		}
		return authorizeApkPublisher(ctx, server.URL, path, "研发 Mac", open, io.Discard, time.Millisecond)
	}
	if err := cloud.APKLibraryWithCredential(t.Context(), server.URL, file+".missing", io.Discard, credential); err == nil || opened != 0 || len(keys) != 0 {
		t.Fatal("missing APK triggered authorization")
	}
	for range 2 {
		var receipt bytes.Buffer
		if err := cloud.APKLibraryWithCredential(t.Context(), server.URL, file, &receipt, credential); err != nil || !strings.Contains(receipt.String(), "com.example.publisher") {
			t.Fatalf("publish failed: %v", err)
		}
	}
	if opened != 1 || uploads.Load() != 2 || len(keys) < 4 {
		t.Fatalf("opens=%d, uploads=%d, requests=%d", opened, uploads.Load(), len(keys))
	}
	for _, k := range keys {
		if k != keys[0] {
			t.Fatal("machine key changed")
		}
	}
	otherMac, err := apkPublisherKey(t.Context(), filepath.Join(t.TempDir(), "publisher"), server.URL)
	if err != nil {
		t.Fatal(err)
	}
	otherSite, err := apkPublisherKey(t.Context(), path, "https://another.example")
	if err != nil {
		t.Fatal(err)
	}
	if "Bearer "+otherMac == keys[0] || "Bearer "+otherSite == keys[0] {
		t.Fatal("key reused across installations or sites")
	}
	if _, err := os.Stat(filepath.Join(dir, "config.json")); !os.IsNotExist(err) {
		t.Fatal("publisher modified device Runner config")
	}
}
