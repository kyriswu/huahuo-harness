//go:build darwin && cgo

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

const releaseTestTeam = "ABC123DE45"

func TestPrepareDesktopReleasePublishesVerifiedBytes(t *testing.T) {
	source := releaseFixture(t, "xar!signed-and-stapled")
	root := t.TempDir()
	verified := 0
	verify := func(_ context.Context, path, team string, manifest desktopRelease) error {
		verified++
		if team != releaseTestTeam || manifest.Arch != "arm64" || manifest.Version != "0.2.1" || path == source {
			t.Fatalf("the wrong staged release was verified: %q, %+v", team, manifest)
		}
		if got := releaseContents(t, path); got != "xar!signed-and-stapled" {
			t.Fatalf("verification saw different package bytes: %q", got)
		}
		if _, err := os.Stat(filepath.Join(root, "arm64", "latest.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("latest is visible before package verification: %v", err)
		}
		return nil
	}
	if err := prepareDesktopRelease(context.Background(), root, "arm64", "0.2.1", source, releaseTestTeam, verify); err != nil {
		t.Fatal(err)
	}
	if verified != 1 {
		t.Fatalf("verified %d packages, want 1", verified)
	}
	archDir := filepath.Join(root, "arm64")
	if got := releaseContents(t, filepath.Join(archDir, "latest.json")); got != "{\"version\":\"0.2.1\"}\n" {
		t.Fatalf("unexpected latest content: %q", got)
	}
	versionDir := filepath.Join(archDir, "0.2.1")
	var manifest desktopRelease
	if err := json.Unmarshal([]byte(releaseContents(t, filepath.Join(versionDir, "manifest.json"))), &manifest); err != nil {
		t.Fatal(err)
	}
	contents := releaseContents(t, filepath.Join(versionDir, "HuahuoRunner-0.2.1-macos-arm64.pkg"))
	want := desktopRelease{Version: "0.2.1", Arch: "arm64", SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(contents))),
		Size: int64(len(contents)), Filename: "HuahuoRunner-0.2.1-macos-arm64.pkg"}
	if manifest != want || contents != "xar!signed-and-stapled" {
		t.Fatalf("published metadata/bytes differ: %+v, %q", manifest, contents)
	}
}

func TestPrepareDesktopReleaseRejectsVerificationFailure(t *testing.T) {
	root := t.TempDir()
	source := releaseFixture(t, "xar!unsigned")
	rejected := errors.New("notarization proof missing")
	verify := func(context.Context, string, string, desktopRelease) error { return rejected }
	err := prepareDesktopRelease(context.Background(), root, "amd64", "0.2.1", source, releaseTestTeam, verify)
	if !errors.Is(err, rejected) {
		t.Fatalf("got %v, want verifier failure", err)
	}
	if entries, err := os.ReadDir(filepath.Join(root, "amd64")); err != nil || len(entries) != 0 {
		t.Fatalf("rejected package left publishable files: %v %v", entries, err)
	}
}

func TestPrepareDesktopReleaseKeepsReleasedFilesAndLatestMonotonic(t *testing.T) {
	root := t.TempDir()
	source, other := releaseFixture(t, "xar!original"), releaseFixture(t, "xar!changed")
	verify := func(context.Context, string, string, desktopRelease) error { return nil }
	publish := func(version, packagePath string) error {
		return prepareDesktopRelease(context.Background(), root, "arm64", version, packagePath, releaseTestTeam, verify)
	}
	if err := publish("0.2.1", source); err != nil {
		t.Fatal(err)
	}
	archDir := filepath.Join(root, "arm64")
	if err := os.Remove(filepath.Join(archDir, "latest.json")); err != nil {
		t.Fatal(err)
	}
	if err := publish("0.2.1", source); err != nil {
		t.Fatalf("an identical release could not repair latest: %v", err)
	}
	if err := publish("0.2.1", other); err == nil {
		t.Fatal("the publisher accepted different bytes under an existing version")
	}
	if err := publish("0.2.2", other); err != nil {
		t.Fatal(err)
	}
	if err := publish("0.2.1", source); err == nil {
		t.Fatal("an older release was allowed to replace latest")
	}
	if _, err := os.Stat(filepath.Join(archDir, "0.2.1")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("retired package is still published: %v", err)
	}
	if got := releaseContents(t, filepath.Join(archDir, "latest.json")); got != "{\"version\":\"0.2.2\"}\n" {
		t.Fatalf("latest was moved back: %q", got)
	}
}

func TestPrepareDesktopReleaseRejectsAnInvalidLatestPointer(t *testing.T) {
	root := t.TempDir()
	archDir := filepath.Join(root, "arm64")
	if err := os.Mkdir(archDir, 0700); err != nil {
		t.Fatal(err)
	}
	latest := filepath.Join(archDir, "latest.json")
	if err := os.WriteFile(latest, []byte(`{"version":"0.2.1","unexpected":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	verify := func(context.Context, string, string, desktopRelease) error { return nil }
	if err := prepareDesktopRelease(context.Background(), root, "arm64", "0.2.2", releaseFixture(t, "xar!new"), releaseTestTeam, verify); err == nil {
		t.Fatal("the publisher accepted metadata the Cloud would reject")
	}
}

func releaseFixture(t *testing.T, contents string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "input.pkg")
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func releaseContents(t *testing.T, path string) string {
	t.Helper()
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(contents)
}
