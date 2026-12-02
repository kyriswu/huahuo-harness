package android

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func TestTwoDevicesSnapshotOneCachedDownload(t *testing.T) {
	const body = "shared test build"
	hash := hardwareDigest(body)
	var downloads atomic.Int32
	started, finish := make(chan struct{}), make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	options := TaskBuildOptions{APKID: hash, CacheDir: t.TempDir(), DownloadUploaded: func(ctx context.Context, w io.Writer) error {
		if downloads.Add(1) == 1 {
			close(started)
		}
		select {
		case <-finish:
		case <-ctx.Done():
			return ctx.Err()
		}
		_, err := io.WriteString(w, body)
		return err
	}}
	results := make(chan error, 2)
	paths := []string{filepath.Join(t.TempDir(), "a.apk"), filepath.Join(t.TempDir(), "b.apk")}
	go func() { results <- snapshotTaskAPK(ctx, options, hash, paths[0]) }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	stopped, stop := context.WithCancel(ctx)
	stop()
	if err := snapshotTaskAPK(stopped, options, hash, paths[1]); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled waiter reached the cache", err)
	}
	go func() { results <- snapshotTaskAPK(ctx, options, hash, paths[1]) }()
	close(finish)
	for range paths {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range paths {
		b, err := os.ReadFile(path)
		if err != nil || string(b) != body || downloads.Load() != 1 {
			t.Fatalf("snapshot %s: %q, %v, %d downloads", path, b, err, downloads.Load())
		}
	}
}

func TestTaskBuildReusesVerifiedCacheAndRechecksInstalledBuild(t *testing.T) {
	ctx := context.Background()
	const body = "task APK contents"
	hash := hardwareDigest(body)
	installed, installs, downloads, intents := false, 0, 0, 0
	f := fixture{serial: testSerial}
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if binary == "aapt2-fixture" {
			return []byte("package: name='" + appID + "' versionCode='20' versionName='2.0'\n"), nil
		}
		if len(args) > 2 && args[0] == "-t" && args[1] == "41" {
			switch strings.Join(args[2:], " ") {
			case "shell pm list packages " + appID:
				if installed {
					return []byte("package:" + appID + "\n"), nil
				}
				return nil, nil
			case "shell pm path " + appID:
				return []byte("package:/data/test/base.apk\n"), nil
			case "shell sha256sum /data/test/base.apk":
				return []byte(hash + "  /data/test/base.apk\n"), nil
			case "shell dumpsys package " + appID:
				return []byte("  versionName=2.0\n"), nil
			}
			if args[2] == "install" {
				installs++
				installed = true
				return []byte("Success\n"), nil
			}
		}
		return f.run(ctx, limit, binary, args...)
	}})
	session, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	cache := t.TempDir()
	config := TaskBuildOptions{AppID: appID, APKID: hash, CacheDir: cache, AAPT2Path: "aapt2-fixture",
		DownloadUploaded: func(_ context.Context, dst io.Writer) error {
			downloads++
			_, err := io.WriteString(dst, body)
			return err
		},
		BeforeInstall: func(context.Context) error { intents++; return nil },
	}
	if err := session.EnsureTaskBuild(ctx, config); !errors.Is(err, ErrTaskBuildMismatch) || installs != 0 || downloads != 0 {
		t.Fatalf("verify-only mutated device or cache: %v", err)
	}
	config.CanInstall = true
	if err := session.EnsureTaskBuild(ctx, config); err != nil || installs != 1 || downloads != 1 || intents != 1 {
		t.Fatalf("initial build err=%v installs=%d downloads=%d intents=%d", err, installs, downloads, intents)
	}
	if err := session.EnsureTaskBuild(ctx, config); err != nil || installs != 1 || downloads != 1 {
		t.Fatalf("exact installed build was not reused: %v", err)
	}
	installed = false
	if err := session.EnsureTaskBuild(ctx, config); err != nil || installs != 2 || downloads != 1 {
		t.Fatalf("verified cached build was not reused: %v", err)
	}
	if err := os.WriteFile(filepath.Join(cache, hash+".apk"), []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	installed = false
	if err := session.EnsureTaskBuild(ctx, config); err != nil || installs != 3 || downloads != 2 {
		t.Fatalf("corrupt cache was trusted: %v installs=%d downloads=%d", err, installs, downloads)
	}
}

func TestUnsupportedVersionModesAreTypedAndHaveNoEffects(t *testing.T) {
	f := fixture{serial: testSerial}
	s, err := f.driver().Bind(context.Background(), service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	before := len(f.calls)
	for _, build := range []protocol.Build{
		{InstallMode: "android_oss", Delivery: "phone"},
		{InstallMode: "android_oss", Delivery: "runner", ClearData: true},
		{InstallMode: "ios_testflight"},
	} {
		if err := s.EnsureTaskBuild(context.Background(), TaskBuildOptions{AppID: appID, Build: &build, CanInstall: true}); !errors.Is(err, ErrTaskBuildUnsupported) {
			t.Fatalf("%+v returned %v", build, err)
		}
	}
	if len(f.calls) != before {
		t.Fatal("unsupported build ran an Android command")
	}
}

func response(status int, payload string, headers http.Header) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(payload)), Header: headers, ContentLength: int64(len(payload))}
}

func TestOSSRedirectsStayApprovedAndResumeExactFraming(t *testing.T) {
	ctx := context.Background()
	f, err := os.CreateTemp(t.TempDir(), "*.part")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	calls := 0
	origins := []string{"https://short.example", "https://actual.example"}
	request := func(_ context.Context, target *url.URL, headers http.Header) (*http.Response, error) {
		calls++
		switch calls {
		case 1:
			return response(302, "", http.Header{"Location": {"https://actual.example/file.apk?signature=ABC"}}), nil
		case 2:
			if target.RawQuery != "signature=ABC" || headers.Get("Range") != "" {
				t.Fatal("unexpected redirected initial GET")
			}
			out := response(200, "prefix", http.Header{"Etag": {`"version"`}})
			out.ContentLength = int64(len("prefixsuffix"))
			return out, nil
		case 3:
			if target.Host != "actual.example" || headers.Get("Range") != "bytes=6-" || headers.Get("If-Match") != `"version"` {
				return nil, fmt.Errorf("requested invalid OSS continuation")
			}
			return response(206, "suffix", http.Header{"Etag": {`"version"`}, "Content-Range": {"bytes 6-11/12"}}), nil
		default:
			return nil, fmt.Errorf("unexpected request")
		}
	}
	if err := downloadOSS(ctx, "https://short.example/link", origins, f, request); err != nil || calls != 3 {
		t.Fatalf("download failed: %v calls=%s", err, strconv.Itoa(calls))
	}
	if actual, err := os.ReadFile(f.Name()); err != nil || string(actual) != "prefixsuffix" {
		t.Fatalf("bad downloaded file: %q %v", actual, err)
	}
	if err := downloadOSS(ctx, "https://short.example/link", origins, f, func(_ context.Context, _ *url.URL, _ http.Header) (*http.Response, error) {
		return response(302, "", http.Header{"Location": {"https://foreign.example/file.apk?signature=SECRET"}}), nil
	}); !errors.Is(err, ErrTaskArtifact) || strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("unexpected unapproved redirect failure: %v", err)
	}
}

func TestOSSAddressFilteringPreservesApprovedPrivateEndpoints(t *testing.T) {
	for _, input := range []string{"127.0.0.1", "169.254.169.254", "0.0.0.0", "::1", "::ffff:127.0.0.1", "fd00:ec2::254", "fe80::1"} {
		if allowedOSSAddress(netip.MustParseAddr(input)) {
			t.Errorf("restricted address %s was accepted", input)
		}
	}
	for _, input := range []string{"10.1.2.3", "172.16.4.2", "192.168.1.2", "fd00:1111::1", "8.8.4.4"} {
		if !allowedOSSAddress(netip.MustParseAddr(input)) {
			t.Errorf("expected allowed address %s", input)
		}
	}
}

func TestCacheReserveAccountsForFreshPartialAndEvictsOnlyOwnedEntries(t *testing.T) {
	dir := t.TempDir()
	recent := time.Now()
	old := recent.Add(-2 * 24 * time.Hour)
	create := func(name string, size int64, stamp time.Time) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Truncate(path, size); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
		return path
	}
	cache := create(strings.Repeat("a", 64)+".apk", 64*mib, old)
	stale := create(".task-apk-123.part", 5*mib, old)
	fresh := create(".task-apk-456.part", 5*mib, recent)
	unrelated := create("other.part", 5*mib, old)
	if err := pruneTaskCache(dir, "", maxAPKBytes+5*mib, maxAPKBytes); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{cache, stale} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected cache-owned file to disappear: %v", err)
		}
	}
	for _, path := range []string{fresh, unrelated} {
		if _, err := os.Stat(path); err != nil {
			t.Fatal(err)
		}
	}
	if err := pruneTaskCache(dir, "", maxAPKBytes, maxAPKBytes); !errors.Is(err, ErrTaskArtifact) {
		t.Fatalf("fresh partial was not charged against reserve: %v", err)
	}
}
