package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type updateTransport func(*http.Request) (*http.Response, error)

func (f updateTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func updateResponse(code int, body string) *http.Response {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}
}

func updateFixture(t *testing.T) (*desktopUpdater, runnerConfig, desktopRelease, string) {
	t.Helper()
	config := runnerConfig{
		CloudURL: "https://harness.example.test/admin",
		NodeID:   "test-node", Token: strings.Repeat("synthetic-update-token-", 2),
		DesktopUpdateTeamID: "ABC123DE45",
	}
	const payload = "xar!synthetic package stream"
	digest := sha256.Sum256([]byte(payload))
	release := desktopRelease{Version: "0.10.0", Arch: "arm64", SHA256: hex.EncodeToString(digest[:]), Size: int64(len(payload)), Filename: "runner-0.10.0.pkg"}
	path := filepath.Join(t.TempDir(), "config.json")
	if err := saveConfig(path, config); err != nil {
		t.Fatal(err)
	}
	updater := newDesktopUpdater(path, "0.9.9", "arm64")
	return updater, config, release, payload
}

func manifestResponse(release desktopRelease) *http.Response {
	raw, _ := json.Marshal(release)
	return updateResponse(http.StatusOK, string(raw))
}

func TestDesktopUpdateDormantAndDoesNotDownloadOlderVersion(t *testing.T) {
	u, config, release, _ := updateFixture(t)
	calls := 0
	release.Version = "0.9.8"
	u.client.Transport = updateTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.Path != desktopReleasePath {
			t.Fatalf("unexpected update download: %s", r.URL.Path)
		}
		return manifestResponse(release), nil
	})
	config.DesktopUpdateTeamID = ""
	if err := saveConfig(u.configPath, config); err != nil {
		t.Fatal(err)
	}
	if got, err := u.check(t.Context(), ""); got != nil || err != nil || calls != 0 {
		t.Fatal("updater contacted the network without a pinned team")
	}
	config.DesktopUpdateTeamID = "ABC123DE45"
	config.CloudURL = "http://127.0.0.1:4111"
	if err := saveConfig(u.configPath, config); err != nil {
		t.Fatal(err)
	}
	if got, err := u.check(t.Context(), ""); got != nil || err == nil || calls != 0 {
		t.Fatal("updater allowed a plain HTTP source")
	}
	config.CloudURL = "https://harness.example.test/admin"
	if err := saveConfig(u.configPath, config); err != nil {
		t.Fatal(err)
	}
	if got, err := u.check(t.Context(), ""); got != nil || err != nil || calls != 1 {
		t.Fatal("updater staged a release older than the installed version")
	}
}

func TestDesktopUpdateOnlyStagesVerifiedPrivatePackage(t *testing.T) {
	u, config, release, payload := updateFixture(t)
	fetches, verifies := 0, 0
	u.client.Transport = updateTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet || r.URL.Scheme != "https" || r.URL.Host != "harness.example.test" ||
			r.Header.Get("Authorization") != "Bearer "+config.Token || r.Header.Get("X-Harness-Runner-Node") != config.NodeID ||
			r.URL.Query().Get("arch") != release.Arch {
			t.Fatal("unexpected cloud update request")
		}
		switch r.URL.Path {
		case desktopReleasePath:
			return manifestResponse(release), nil
		case desktopReleasePath + "/package":
			if r.URL.Query().Get("version") != release.Version {
				t.Fatal("incorrect package version query")
			}
			fetches++
			return updateResponse(http.StatusOK, payload), nil
		default:
			t.Fatal("unexpected update URL")
			return nil, nil
		}
	})
	u.verify = func(_ context.Context, path, team string, reported desktopRelease) error {
		verifies++
		if team != config.DesktopUpdateTeamID || reported != release || !matchingUpdateFile(path, reported) {
			return errors.New("invalid verifier input")
		}
		return nil
	}
	staged, err := u.check(t.Context(), "")
	if err != nil || staged == nil || fetches != 1 || verifies != 1 {
		t.Fatalf("verified package was not staged: %v", err)
	}
	if !matchingUpdateFile(staged.path, release) || filepath.Dir(staged.path) != u.cacheDir {
		t.Fatal("package was not written to the private cache")
	}
	files, err := os.ReadDir(u.cacheDir)
	if err != nil || len(files) != 1 || !updateCachePattern.MatchString(files[0].Name()) {
		t.Fatal("unexpected temporary or unverified update cache entries")
	}
	again, err := u.check(t.Context(), "")
	if err != nil || again == nil || again.path != staged.path || fetches != 1 || verifies != 2 {
		t.Fatalf("cached package was not verified again: %v", err)
	}
}

func TestDesktopUpdateRejectsRedirectsBadManifestAndUnverifiedBytes(t *testing.T) {
	t.Run("manifest redirect", func(t *testing.T) {
		u, _, _, _ := updateFixture(t)
		requests := 0
		u.client.Transport = updateTransport(func(r *http.Request) (*http.Response, error) {
			requests++
			if r.URL.Host != "harness.example.test" {
				t.Fatal("redirect was followed")
			}
			result := updateResponse(http.StatusFound, "")
			result.Header.Set("Location", "https://untrusted.example.test/update")
			return result, nil
		})
		if candidate, err := u.check(t.Context(), ""); candidate != nil || err == nil || requests != 1 {
			t.Fatal("manifest redirect was not rejected")
		}
	})
	cases := []struct {
		name          string
		body          string
		change        func(*desktopRelease)
		redirect      bool
		verifierCalls int
	}{
		{name: "wrong architecture", change: func(release *desktopRelease) { release.Arch = "amd64" }},
		{name: "unsafe filename", change: func(release *desktopRelease) { release.Filename = "../escape.pkg" }},
		{name: "oversize metadata", change: func(release *desktopRelease) { release.Size = desktopReleaseMaxBytes + 1 }},
		{name: "artifact redirect", redirect: true},
		{name: "bad package header", body: "zip!synthetic package stream"},
		{name: "short body", body: "xar!short"},
		{name: "oversize stream", body: "xar!synthetic package streamextra bytes"},
		{name: "bad digest", body: "xar!synthetic package streaM"},
		{name: "rejected signer", body: "xar!synthetic package stream", verifierCalls: 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			u, _, release, _ := updateFixture(t)
			if tc.change != nil {
				tc.change(&release)
			}
			verifies := 0
			u.client.Transport = updateTransport(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host != "harness.example.test" {
					t.Fatal("package redirect was followed")
				}
				if r.URL.Path == desktopReleasePath {
					return manifestResponse(release), nil
				}
				if tc.change != nil {
					t.Fatal("invalid manifest caused a package request")
				}
				if tc.redirect {
					response := updateResponse(http.StatusFound, "")
					response.Header.Set("Location", "https://untrusted.example.test/package")
					return response, nil
				}
				response := updateResponse(http.StatusOK, tc.body)
				response.ContentLength = -1
				return response, nil
			})
			u.verify = func(context.Context, string, string, desktopRelease) error {
				verifies++
				return errors.New("fixture rejected signer")
			}
			if candidate, err := u.check(t.Context(), ""); candidate != nil || err == nil || verifies != tc.verifierCalls {
				t.Fatal("invalid package was not rejected before staging")
			}
			entries, err := os.ReadDir(u.cacheDir)
			if !os.IsNotExist(err) && (err != nil || len(entries) != 0) {
				t.Fatal("unverified files remained in cache")
			}
		})
	}
}

func TestDesktopUpdateRequiresExplicitOpenAndRefetchesOffer(t *testing.T) {
	u, _, release, payload := updateFixture(t)
	u.client.Transport = updateTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == desktopReleasePath {
			return manifestResponse(release), nil
		}
		return updateResponse(http.StatusOK, payload), nil
	})
	opened := make(chan string, 2)
	ready := make(chan string, 2)
	u.verify = func(context.Context, string, string, desktopRelease) error { return nil }
	u.open = func(_ context.Context, path string) error {
		opened <- path
		return nil
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go u.run(ctx, func(_ string, _ bool, version string) {
		if version != "" {
			ready <- version
		}
	}, func(string) {})
	awaitReady := func() {
		t.Helper()
		select {
		case <-ready:
		case <-time.After(2 * time.Second):
			t.Fatal("no verified package offered in tray")
		}
	}
	u.request()
	awaitReady()
	if len(opened) != 0 {
		t.Fatal("checking for an update opened Installer")
	}
	u.request()
	awaitReady()
	if len(opened) != 0 {
		t.Fatal("explicit check opened a previously offered release")
	}
	release.Version = "0.10.1"
	u.requestOpen()
	awaitReady()
	if len(opened) != 0 {
		t.Fatal("a superseding release opened on the old offer's click")
	}
	u.requestOpen()
	awaitReady()
	select {
	case path := <-opened:
		if !strings.Contains(filepath.Base(path), "-0.10.1-") || !matchingUpdateFile(path, release) {
			t.Fatal("Installer received a different path than the verified release")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("explicit user action did not open verified release")
	}
}
