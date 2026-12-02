//go:build darwin && cgo

package main

import (
	"bytes"
	"context"
	_ "embed"
	"errors"
	"huahuo.dev/harness/runner/macpkg"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	desktopPackageID = "com.hangzhouchuda.huahuo-runner.pkg"
	desktopAppID     = "com.hangzhouchuda.huahuo-runner"
)

var installerIdentity = regexp.MustCompile(`(?m)^\s*1\.\s+Developer ID Installer: [^\r\n]+ \(([A-Z0-9]{10})\)[ \t]*\r?$`)

func verifyDesktopPackage(ctx context.Context, path, team string, release desktopRelease) error {
	if err := verifyDesktopEnvelope(ctx, path, team); err != nil {
		return err
	}
	return verifyDesktopPayload(ctx, path, release, false)
}

func verifyDesktopPayload(ctx context.Context, path string, release desktopRelease, requireProduct bool) error {
	scratch, err := os.MkdirTemp("", "huahuo-package-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	expanded := filepath.Join(scratch, "expanded")
	bundle, err := expandDesktopPayload(ctx, path, expanded, release)
	if err == nil && requireProduct && !strings.HasPrefix(bundle, filepath.Join(expanded, "Runner.pkg", "Payload")+string(filepath.Separator)) {
		return errors.New("preview staging requires a Runner Distribution package")
	}
	return err
}

func verifyDesktopEnvelope(ctx context.Context, path, team string) error {
	signature, err := updateToolOutput(ctx, "/usr/sbin/pkgutil", "--check-signature", path)
	if err != nil || !bytes.Contains(signature, []byte("Signed with a trusted timestamp")) || !installerSignedBy(signature, team) {
		return errors.New("更新安装包没有可信且匹配团队的 Developer ID Installer 签名。")
	}
	assessment, err := updateToolOutput(ctx, "/usr/sbin/spctl", "--assess", "--type", "install", "--raw", "--ignore-cache", "--no-cache", path)
	if err != nil || !isNotarizedDesktopPackage(assessment) {
		return errors.New("macOS 未确认此更新安装包通过 Apple 公证。")
	}
	return nil
}

// Supports existing flat components as well as the single-component product
// that offers both Installer domains. Accept only the packaged Runner app.
func expandDesktopPayload(ctx context.Context, path, target string, r desktopRelease) (string, error) {
	return macpkg.Expand(ctx, path, target, r.Version, r.Arch, publishedLoginAgent)
}
func desktopDistributionMatches(data []byte, r desktopRelease) bool {
	return macpkg.MatchesDistribution(data, r.Version, r.Arch)
}
func installerSignedBy(output []byte, team string) bool {
	found := installerIdentity.FindAllSubmatch(output, 2)
	return len(found) == 1 && string(found[0][1]) == team
}

func desktopPackageMatches(raw []byte, version string) bool {
	return macpkg.MatchesComponent(raw, version, false)
}
func updateToolOutput(ctx context.Context, path string, args ...string) ([]byte, error) {
	return macpkg.ToolOutput(ctx, path, args...)
}
func openDesktopInstaller(parent context.Context, path string) error {
	cmd := exec.CommandContext(parent, "/usr/bin/open", "-W", "-n", "-a", "/System/Library/CoreServices/Installer.app", path)
	cmd.Env = []string{"LC_ALL=C"}
	return cmd.Run()
}

//go:embed scripts/runner-agent.plist
var publishedLoginAgent []byte
