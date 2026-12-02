//go:build darwin && cgo

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/macpkg"
	"huahuo.dev/harness/runner/runner"
)

type menuReleaseClient interface {
	LatestMacRelease(context.Context, string, bool) (*cloud.MacRelease, error)
	DownloadMacRelease(context.Context, cloud.MacRelease, io.Writer) error
}

type menuUpdater struct {
	current, arch string
	preview       bool
	source        menuReleaseClient
	drain         interface {
		Reserve() (<-chan struct{}, func(), bool)
	}
	install func(context.Context, cloud.MacRelease, string) error
	report  func(string, bool)
	stop    func()
}

var macVersion = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

// A preview only consults its team's bound origin. A distribution-signed app
// uses the signed release route and pins both Installer and Application teams.
func plistValue(ctx context.Context, file, key string) string {
	raw, err := exec.CommandContext(ctx, "/usr/bin/plutil", "-extract", key, "raw", "-o", "-", file).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func (u menuUpdater) run(ctx context.Context, clicks <-chan struct{}) {
	var offered *cloud.MacRelease
	u.report("检查更新…", true)
	for {
		select {
		case <-ctx.Done():
			return
		case <-clicks:
		}
		u.report("正在检查更新…", false)
		lookup, cancel := context.WithTimeout(ctx, 30*time.Second)
		latest, err := u.source.LatestMacRelease(lookup, u.arch, u.preview)
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			offered = nil
			u.report("检查失败，点击重试", true)
			continue
		}
		if latest == nil {
			offered = nil
			u.report("暂无已发布更新 · 再次检查", true)
			continue
		}
		if !cloud.NewerMacVersion(latest.Version, u.current) {
			offered = nil
			u.report("已是最新版 · 再次检查", true)
			continue
		}
		if offered == nil || *offered != *latest {
			offered = latest
			u.report("更新到 "+latest.Version, true)
			continue
		}
		if err := u.apply(ctx, *latest); err != nil {
			if ctx.Err() != nil {
				return
			}
			offered = nil
			u.report(err.Error()+" · 重新检查", true)
			continue
		}
		u.report("更新完成，正在重启", false)
		return
	}
}
func (u menuUpdater) apply(ctx context.Context, r cloud.MacRelease) error {
	ready, release, ok := u.drain.Reserve()
	if !ok {
		return errors.New("已有更新正在处理")
	}
	installed := false
	defer func() {
		// Release the idle slot only after a successful handoff stopped this Runner.
		if installed {
			u.stop()
		}
		release()
	}()
	u.report("等待当前任务结束后更新…", false)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-ready:
	}
	u.report("正在下载 "+r.Version+"…", false)
	temp, err := os.MkdirTemp("", "huahuo-menu-update-")
	if err != nil {
		return errors.New("无法创建更新临时目录")
	}
	defer os.RemoveAll(temp)
	name := filepath.Join(temp, "update.pkg")
	file, err := os.OpenFile(name, os.O_EXCL|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("无法保存更新包")
	}
	err = u.source.DownloadMacRelease(ctx, r, file)
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		return errors.New("下载或摘要校验失败")
	}
	u.report("正在校验并安装 "+r.Version+"…", false)
	if err = u.install(ctx, r, name); err != nil {
		return err
	}
	installed = true
	return nil
}

func runMenuUpdates(ctx context.Context, stop context.CancelFunc, drain *runner.UpdateDrain, exe string, cfg config, original os.FileInfo, configPath string, initialConfig os.FileInfo, requests <-chan struct{}, report func(string, bool)) {
	bundle := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
	plist := filepath.Join(bundle, "Contents/Info.plist")
	current := plistValue(ctx, plist, "CFBundleShortVersionString")
	signature, sigErr := exec.CommandContext(ctx, "/usr/bin/codesign", "--display", "--verbose=4", bundle).CombinedOutput()
	internal, team, trusted := installedUpdateChannel(string(signature), plistValue(ctx, plist, "HHInternalPreview") == "true", plistValue(ctx, plist, "HHUpdateTeam"))
	if sigErr != nil || !trusted {
		report("检查更新（无法核对已安装应用的签名）", false)
		return
	}
	home, err := os.UserHomeDir()
	expectedApp := filepath.Join(home, "Applications", "花火 Runner.app")
	client, clientErr := cloud.New(cfg.CloudURL, cfg.NodeID, cfg.Token)
	if err != nil || clientErr != nil || bundle != expectedApp || !macVersion.MatchString(current) {
		report("检查更新（请从用户应用程序启动已绑定版本）", false)
		return
	}
	u := menuUpdater{current: current, arch: runtime.GOARCH, preview: internal, source: client, drain: drain, report: report, stop: stop}
	u.install = func(parent context.Context, r cloud.MacRelease, pkg string) error {
		if installationChanged(exe, original) || installationChanged(configPath, initialConfig) {
			return errors.New("版本或绑定已变更")
		}
		installCtx, cancel := context.WithTimeout(parent, 3*time.Minute)
		defer cancel()
		if err := verifyMenuPackage(installCtx, pkg, r, home, team); err != nil {
			return err
		}
		if err := exec.CommandContext(installCtx, "/usr/sbin/installer", "-pkg", pkg, "-target", "CurrentUserHomeDirectory").Run(); err != nil {
			return errors.New("系统安装器未完成更新")
		}
		if plistValue(installCtx, plist, "CFBundleShortVersionString") != r.Version {
			return errors.New("安装后的版本未通过核对")
		}
		return nil
	}
	u.run(ctx, requests)
}

var validUpdateTeam = regexp.MustCompile(`^[A-Z0-9]{10}$`)

// A signed app stays on its signing team's releases even if its channel flag is stale.
func installedUpdateChannel(signature string, preview bool, configuredTeam string) (bool, string, bool) {
	var issuer string
	adhoc := false
	for _, line := range strings.Split(signature, "\n") {
		if s, ok := strings.CutPrefix(line, "TeamIdentifier="); ok {
			issuer = s
		}
		if line == "Signature=adhoc" {
			adhoc = true
		}
	}
	if validUpdateTeam.MatchString(issuer) && (configuredTeam == "" || configuredTeam == issuer) {
		return false, issuer, true
	}
	return true, "", preview && adhoc && issuer == "not set" && configuredTeam == ""
}

func verifyMenuPackage(ctx context.Context, pkg string, r cloud.MacRelease, home, team string) error {
	agent, err := os.ReadFile(filepath.Join(home, "Library/LaunchAgents", agentLabel+".plist"))
	if err != nil || len(agent) == 0 {
		return errors.New("无法核对当前登录项")
	}
	if team != "" {
		signature, err := macpkg.ToolOutput(ctx, "/usr/sbin/pkgutil", "--check-signature", pkg)
		expected := regexp.MustCompile(`(?m)^\s*1\.\s+Developer ID Installer: [^\r\n]+ \(` + regexp.QuoteMeta(team) + `\)\s*$`)
		if !validUpdateTeam.MatchString(team) || err != nil || !expected.Match(signature) {
			return errors.New("安装包签名团队不匹配")
		}
		if _, err := macpkg.ToolOutput(ctx, "/usr/sbin/spctl", "--assess", "--type", "install", pkg); err != nil {
			return errors.New("系统未认可更新包签名")
		}
	}
	tmp, err := os.MkdirTemp("", "huahuo-verify-update-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	expanded := filepath.Join(tmp, "expanded")
	bundle, err := macpkg.Expand(ctx, pkg, expanded, r.Version, r.Arch, agent)
	if err != nil || bundle != filepath.Join(expanded, "Runner.pkg", "Payload", "Applications", "花火 Runner.app") {
		return errors.New("更新包内容、版本或架构不匹配")
	}
	plist := filepath.Join(bundle, "Contents/Info.plist")
	if plistValue(ctx, plist, "CFBundleIdentifier") != agentLabel || plistValue(ctx, plist, "CFBundleShortVersionString") != r.Version {
		return errors.New("更新应用标识或版本不匹配")
	}
	args := []string{"--verify", "--deep", "--strict"}
	if team != "" {
		args = append(args, "-R", fmt.Sprintf(`anchor apple generic and certificate leaf[subject.OU] = "%s"`, team))
	}
	if _, err := macpkg.ToolOutput(ctx, "/usr/bin/codesign", append(args, bundle)...); err != nil {
		return errors.New("更新应用完整性校验失败")
	}
	return nil
}
