//go:build darwin && cgo

package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"testing"
	"time"
)

// Opt in on a Mac with a WindowServer. The native input targets this test
// window directly, without input-monitoring permission or global mouse events.
func TestDesktopAdminSettingsActionInWebKit(t *testing.T) {
	if os.Getenv("HARNESS_WEBKIT_TEST") != "1" {
		t.Skip("set HARNESS_WEBKIT_TEST=1 to open the isolated WebKit test window")
	}
	page, err := os.ReadFile("../src/cloud/admin.ts")
	if err != nil {
		t.Fatal(err)
	}
	action := regexp.MustCompile(`<a id="desktop-local-settings"[^>]+>[^<]+</a>`).Find(page)
	if len(action) == 0 {
		t.Fatal("settings action missing from the admin page")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, `<!doctype html><meta charset="utf-8">
<style>a {position:absolute; inset:0 auto auto 0; padding:60px} iframe {margin-left:450px} [hidden]{display:none!important}</style>
%s`, action)
		if r.URL.Path != "/frame" {
			fmt.Fprint(w, `<iframe src="/frame"></iframe>`)
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	testWindow := filepath.Join(t.TempDir(), "admin-settings")
	build := exec.CommandContext(ctx, "clang", "-fobjc-arc", "-fblocks", "-mmacosx-version-min=13.0",
		"-framework", "AppKit", "-framework", "WebKit", "-framework", "ServiceManagement",
		"-framework", "UserNotifications", "testdata/admin_settings_action.m", "-o", testWindow)
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building WebKit fixture: %v\n%s", err, output)
	}
	verify := exec.CommandContext(ctx, testWindow, server.URL+"/admin?desktopNode=fixture")
	output, err := verify.CombinedOutput()
	if err != nil {
		t.Fatalf("running WebKit fixture: %v\n%s", err, output)
	}
	t.Logf("%s", output)
}
