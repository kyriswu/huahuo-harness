package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// APKLibrary uses a publisher credential and does not bind a node or acquire a device lease.
func APKLibrary(ctx context.Context, rawURL, token, filePath string, output io.Writer) error {
	return APKLibraryWithCredential(ctx, rawURL, filePath, output, func(context.Context) (string, error) { return token, nil })
}

// APKLibraryWithCredential checks the local file before requesting interactive approval.
func APKLibraryWithCredential(ctx context.Context, rawURL, filePath string, output io.Writer, credential func(context.Context) (string, error)) error {
	root, err := cloudRoot(rawURL)
	if err != nil {
		return err
	}
	method := http.MethodGet
	endpoint := url.URL{Path: protocol.APIPrefix + "/android-builds"}
	var body io.Reader
	var size int64
	if filePath != "" {
		file, err := os.Open(filePath)
		if err != nil {
			return err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > 512<<20 {
			return errors.New("请选择不超过 512 MiB 的 APK 文件")
		}
		size, body = info.Size(), file
		method, endpoint = http.MethodPost, url.URL{Path: protocol.APIPrefix + "/apk", RawQuery: "publish=1"}
	}
	request, err := http.NewRequestWithContext(ctx, method, root.ResolveReference(&endpoint).String(), body)
	if err != nil {
		return err
	}
	token, err := credential(ctx)
	if err != nil {
		return err
	}
	if len(token) < 32 {
		return errors.New("请配置版本库发布凭据 HARNESS_APK_PUBLISH_TOKEN")
	}
	request.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		request.ContentLength = size
		request.Header.Set("Content-Type", "application/octet-stream")
	}
	client := http.Client{Timeout: 5 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		var reason struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&reason)
		return fmt.Errorf("版本库请求失败（HTTP %d）%s", response.StatusCode, reason.Error)
	}
	var result struct {
		Build  *libraryBuild  `json:"build,omitempty"`
		Builds []libraryBuild `json:"builds,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, maxResponse)).Decode(&result); err != nil {
		return err
	}
	if method == http.MethodPost {
		if result.Build == nil || len(result.Build.APKID) != 64 {
			return errors.New("平台没有返回有效的 APK 发布记录")
		}
		return json.NewEncoder(output).Encode(result.Build)
	}
	if result.Builds == nil {
		return errors.New("平台没有返回版本列表")
	}
	return json.NewEncoder(output).Encode(result.Builds)
}

type libraryBuild struct {
	AppID       string `json:"appId"`
	APKID       string `json:"apkId"`
	VersionName string `json:"versionName"`
	VersionCode int64  `json:"versionCode"`
	PublishedAt int64  `json:"publishedAt"`
}
