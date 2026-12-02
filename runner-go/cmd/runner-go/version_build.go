package main

import (
	"context"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

type androidVersionBuild struct {
	driver       *android.Driver
	aapt2, cache string
	origins      []string
	cacheBytes   int64
}

type androidOSSOptions struct {
	AllowedOrigins []string
	CacheMiB       int64
}

func newAndroidVersionBuild(driver *android.Driver, aapt2, cache string, configured ...androidOSSOptions) (*androidVersionBuild, error) {
	var settings androidOSSOptions
	if len(configured) > 0 {
		settings = configured[0]
	}
	if settings.AllowedOrigins == nil {
		if raw := strings.TrimSpace(os.Getenv("HARNESS_ANDROID_OSS_ALLOWED_ORIGINS")); raw != "" {
			settings.AllowedOrigins = strings.Split(raw, ",")
		}
	}
	if len(settings.AllowedOrigins) == 0 {
		return nil, nil
	}
	config := &androidVersionBuild{driver: driver, aapt2: aapt2, cache: cache}
	for _, entry := range settings.AllowedOrigins {
		origin, err := url.Parse(strings.TrimSpace(entry))
		if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil ||
			origin.Opaque != "" || origin.RawQuery != "" || origin.ForceQuery || origin.Fragment != "" ||
			(origin.Path != "" && origin.Path != "/") || strings.ContainsAny(origin.Host, "*\\") {
			return nil, errors.New("HARNESS_ANDROID_OSS_ALLOWED_ORIGINS 需要填写明确的 HTTPS 域名")
		}
		config.origins = append(config.origins, "https://"+strings.ToLower(origin.Host))
	}
	if settings.CacheMiB == 0 {
		if raw := os.Getenv("HARNESS_ANDROID_OSS_CACHE_MIB"); raw != "" {
			mib, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || mib <= 0 {
				return nil, errors.New("HARNESS_ANDROID_OSS_CACHE_MIB 须为 512 到 16384")
			}
			settings.CacheMiB = mib
		}
	}
	if settings.CacheMiB != 0 && (settings.CacheMiB < 512 || settings.CacheMiB > 16384) {
		return nil, errors.New("安卓 OSS APK 缓存容量须为 512 到 16384 MiB")
	}
	config.cacheBytes = settings.CacheMiB * 1024 * 1024
	return config, nil
}

func (p *androidVersionBuild) PrepareVersionBuild(ctx context.Context, device protocol.Device, job protocol.Job, canInstall bool,
	waitDeadline time.Time, beforeInstall func(context.Context, time.Time) error, report func(string)) error {
	if !runner.SupportsVersionBuild(job) || (job.VersionConfig.Delivery == "runner" && p.aapt2 == "") {
		return runner.ErrVersionBuildUnsupported
	}
	session, err := p.driver.Bind(ctx, device.ConnectionID, device.HardwareHash)
	if err != nil {
		return mapAndroidError(err)
	}
	if job.BuildCheckOnly {
		canInstall, waitDeadline = false, time.Time{}
	}
	build := *job.VersionConfig
	// Clearing data has its own lease and durable intent after the build is verified.
	build.ClearData = false
	options := android.TaskBuildOptions{
		AppID: job.AppID, Build: &build, CanInstall: canInstall, AAPT2Path: p.aapt2,
		CacheDir: p.cache, CacheBytes: p.cacheBytes, AllowedOrigins: p.origins, Report: report, DownloadTimeout: 3 * time.Minute,
	}
	if job.VersionConfig.Delivery == "phone" {
		err := session.PreparePhoneAPK(ctx, options, canInstall, waitDeadline, beforeInstall)
		if errors.Is(err, android.ErrPhoneInstallTimeout) {
			return errors.Join(runner.ErrInstallConfirmationTimeout, err)
		}
		return mapAndroidError(err)
	}
	started := false
	options.BeforeInstall = func(ctx context.Context) error {
		if beforeInstall == nil {
			return runner.ErrVersionBuildLease
		}
		check, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		state, err := session.ScreenPower(check)
		if err != nil {
			return err
		}
		if state.Lock != "unlocked" || state.Display != "on" {
			return errors.New("请解锁安卓测试手机并保持亮屏，再重试 OSS APK 安装。")
		}
		if err := beforeInstall(ctx, time.Time{}); err != nil {
			return err
		}
		started = true
		return nil
	}
	err = session.EnsureTaskBuild(ctx, options)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, android.ErrIdentity) || errors.Is(err, android.ErrAPKInstallCancelled) {
		return mapAndroidInstallError(err)
	}
	if started && errors.Is(err, context.DeadlineExceeded) {
		return errors.New("等待安卓 APK 安装结果超时。请在手机上核对是否出现安装确认或已完成安装。")
	}
	if started && (errors.Is(err, android.ErrADB) || errors.Is(err, android.ErrAPKInstall)) {
		return errors.New("安卓手机未确认安装成功。请核对安装权限、签名与版本，并查看手机上的确认提示。")
	}
	return mapAndroidError(err)
}

func mapAndroidInstallError(err error) error {
	if errors.Is(err, android.ErrAPKInstallCancelled) {
		return runner.ErrInstallCancelled
	}
	return mapAndroidError(err)
}

func (p *androidVersionBuild) ClearVerifiedData(ctx context.Context, d protocol.Device, job protocol.Job, authorize func(context.Context) error) error {
	build := job.VersionConfig
	if build == nil || !build.ClearData || build.Delivery != "runner" || job.BuildCheckOnly || job.DeviceID != d.HardwareHash || !runner.SupportsVersionBuild(job) {
		return runner.ErrVersionBuildUnsupported
	}
	session, err := p.driver.Bind(ctx, d.ConnectionID, d.HardwareHash)
	if err != nil {
		return mapAndroidError(err)
	}
	return mapAndroidError(session.ClearVerifiedData(ctx, job.AppID, build.FileHash, build.ExpectedVersion, authorize))
}
