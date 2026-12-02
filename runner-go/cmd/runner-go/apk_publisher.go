package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"time"

	"huahuo.dev/harness/runner/cloud"
)

func apkCommand(ctx context.Context, file string, output io.Writer) error {
	origin := os.Getenv("HARNESS_CLOUD_URL")
	if token := os.Getenv("HARNESS_APK_PUBLISH_TOKEN"); token != "" {
		return cloud.APKLibrary(ctx, origin, token, file, output)
	}
	if runtime.GOOS != "darwin" || os.Getenv("CI") == "true" {
		return errors.New("自动构建请设置 HARNESS_CLOUD_URL 和 HARNESS_APK_PUBLISH_TOKEN；手动发布可登录花火版本库上传")
	}
	if origin == "" {
		origin = teamCloud
	}
	origin, err := bindingOrigin(origin)
	if err != nil {
		return err
	}
	return cloud.APKLibraryWithCredential(ctx, origin, file, output, func(ctx context.Context) (string, error) {
		config, err := bindingPath("")
		if err != nil {
			return "", err
		}
		open := func(page string) error { return exec.CommandContext(ctx, "/usr/bin/open", page).Run() }
		return authorizeApkPublisher(ctx, origin, config+".apk-publisher", nodeDisplayName(), open, os.Stderr, 3*time.Second)
	})
}

// The publisher uses its own local key per team site. A test-device binding grants no publishing rights.
func apkPublisherKey(ctx context.Context, path, origin string) (string, error) {
	for {
		lock, err := lockBinding(path)
		if !errors.Is(err, errBindingBusy) {
			if err != nil {
				return "", err
			}
			defer lock.Close()
			secret, err := enrollmentSecret(path, origin)
			if err != nil {
				return "", err
			}
			return "hhp_" + secret, nil
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func authorizeApkPublisher(ctx context.Context, origin, path, name string, open func(string) error, notice io.Writer, interval time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	token, err := apkPublisherKey(ctx, path, origin)
	if err != nil {
		return "", err
	}
	body, err := json.Marshal(map[string]string{"name": name})
	if err != nil {
		return "", err
	}
	var requestID string
	for {
		reply, retry, err := requestEnrollment(ctx, origin+"/api/harness/v1/apk/publishers/start", token, body)
		switch {
		case err != nil:
			if requestID == "" || !retry {
				return "", err
			}
		case reply.Status == "approved":
			return token, nil
		case reply.Status == "pending" && enrollmentID.MatchString(reply.RequestID):
			if requestID != "" && requestID != reply.RequestID {
				return "", errors.New("发布授权已过期，请重新运行发布命令")
			}
			if requestID == "" {
				deadline := time.UnixMilli(reply.ExpiresAt)
				if !deadline.After(time.Now()) {
					return "", errors.New("发布授权已过期，请重新运行发布命令")
				}
				var stop context.CancelFunc
				ctx, stop = context.WithDeadline(ctx, deadline)
				defer stop()
				requestID = reply.RequestID
				page := origin + "/admin?apkPublisher=" + requestID
				fmt.Fprintf(notice, "请登录团队账号，点击「允许这台 Mac 发布 APK」。Mac 名称 %s，核对码 %s。\n%s\n", name, requestID[:8], page)
				if err := open(page); err != nil {
					fmt.Fprintln(notice, "请在浏览器中打开上面的团队网址。")
				}
			}
		default:
			return "", errors.New("团队后台返回了无效的 APK 发布授权状态")
		}
		select {
		case <-ctx.Done():
			return "", errors.New("本次发布授权已结束，请重新运行发布命令")
		case <-time.After(interval):
		}
	}
}
