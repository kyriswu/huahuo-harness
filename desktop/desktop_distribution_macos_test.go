//go:build darwin && cgo

package main

import (
	"bytes"
	"context"
	"debug/macho"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// Exercise Apple's package tools under a private directory without installing.
func TestInstallerDomainsAndLegacyComponent(t *testing.T) {
	dir := t.TempDir()
	contents := filepath.Join(dir, "root", selfUpdateApp, "Contents")
	if err := os.MkdirAll(filepath.Join(contents, "MacOS"), 0700); err != nil {
		t.Fatal(err)
	}
	const version = "2.3.4"
	writeTemplate := func(source, target, find, replace string) {
		t.Helper()
		data, err := os.ReadFile(source)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, bytes.ReplaceAll(data, []byte(find), []byte(replace)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeTemplate("scripts/Info.plist", filepath.Join(contents, "Info.plist"), "BUILD_VERSION", version)
	cpu, host := uint32(macho.CpuArm64), "arm64"
	if runtime.GOARCH == "amd64" {
		cpu, host = uint32(macho.CpuAmd64), "x86_64"
	}
	var header [32]byte
	binary.LittleEndian.PutUint32(header[0:4], macho.Magic64)
	binary.LittleEndian.PutUint32(header[4:8], cpu)
	binary.LittleEndian.PutUint32(header[12:16], uint32(macho.TypeExec))
	if err := os.WriteFile(filepath.Join(contents, "MacOS", "HuahuoRunner"), header[:], 0700); err != nil {
		t.Fatal(err)
	}
	component, product := filepath.Join(dir, "Runner.pkg"), filepath.Join(dir, "Product.pkg")
	run := func(tool string, args ...string) string {
		t.Helper()
		output, err := exec.Command(tool, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v: %s", tool, err, output)
		}
		return string(output)
	}
	run("/usr/bin/pkgbuild", "--root", filepath.Join(dir, "root"), "--identifier", desktopPackageID, "--version", version, "--install-location", "/Applications", component)
	distPath := filepath.Join(dir, "Distribution.xml")
	writeTemplate("scripts/Distribution.xml", distPath, "MACHO_ARCH", host)
	run("/usr/bin/productbuild", "--distribution", distPath, "--package-path", dir, product)
	domains := strings.Fields(run("/usr/sbin/installer", "-dominfo", "-pkg", product))
	slices.Sort(domains)
	if !slices.Equal(domains, []string{"CurrentUserHomeDirectory", "LocalSystem"}) {
		t.Fatalf("domains = %v", domains)
	}
	release := desktopRelease{Version: version, Arch: runtime.GOARCH}
	for _, fixture := range []string{component, product} {
		if _, err := expandDesktopPayload(context.Background(), fixture, filepath.Join(t.TempDir(), "out"), release); err != nil {
			t.Fatal(err)
		}
		if err := verifyDesktopPackage(context.Background(), fixture, "ABC123DE45", release); err == nil {
			t.Fatal("unsigned fixture passed production trust checks")
		}
	}
	t.Run("stage the product in the manual preview channel", func(t *testing.T) {
		root := t.TempDir()
		for _, item := range []struct{ version, file string }{{version, component}, {"0.0.1", product}} {
			if err := runPrepareDesktopRelease("--prepare-preview", []string{root, release.Arch, item.version, item.file}); err == nil {
				t.Fatal("invalid preview package accepted")
			}
		}
		args := []string{root, release.Arch, version, product}
		for range 2 {
			if err := runPrepareDesktopRelease("--prepare-preview", args); err != nil {
				t.Fatal(err)
			}
		}
		archDir := filepath.Join(root, "desktop-previews", release.Arch)
		wantName := "HuahuoRunner-" + version + "-preview-macos-" + release.Arch + ".pkg"
		var manifest desktopRelease
		if err := readReleaseJSON(filepath.Join(archDir, version+"-preview", "manifest.json"), &manifest); err != nil || manifest.Filename != wantName {
			t.Fatalf("staged preview metadata mismatch: %+v, %v", manifest, err)
		}
		if err := runPrepareDesktopRelease("--prepare-release", append(args, releaseTestTeam)); err == nil {
			t.Fatal("unsigned preview passed the production release command")
		}
	})
	target := filepath.Join(t.TempDir(), "out")
	run("/usr/sbin/pkgutil", "--expand", product, target)
	dist, err := os.ReadFile(filepath.Join(target, "Distribution"))
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range [][2]string{
		{"#Runner.pkg", "https://example.invalid/external.pkg"},
		{"</title>", "</title><script>ignored()</script>"},
		{"enable_currentUserHome=\"true\"", "enable_currentUserHome=\"false\""},
		{"require-scripts=\"false\"", "require-scripts=\"true\""},
		{"visible=\"false\"", "visible=\"true\""},
		{"<choice id=\"runner\"", "<choice selected=\"true\" id=\"runner\""},
	} {
		mutated := strings.Replace(string(dist), invalid[0], invalid[1], 1)
		if mutated == string(dist) || desktopDistributionMatches([]byte(mutated), release) {
			t.Fatalf("invalid distribution accepted: %s", invalid[1])
		}
	}
}
