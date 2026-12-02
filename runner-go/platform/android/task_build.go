package android

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const mib = 1024 * 1024

var (
	ErrTaskBuildUnsupported = errors.New("当前 Go Runner 不支持这项安卓版本准备方式")
	ErrTaskBuildMismatch    = errors.New("手机未安装任务指定的 APK 构建")
	ErrTaskAppMissing       = errors.New("手机未安装任务指定的应用")
	ErrTaskArtifact         = errors.New("无法获取或验证任务 APK")
	expectedVersionPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+~-]{0,79}$`)
	strongETagPattern       = regexp.MustCompile(`^"[!#-~]{1,510}"$`)
	contentRangePattern     = regexp.MustCompile(`^bytes ([0-9]+)-([0-9]+)/([0-9]+)$`)
)

type TaskBuildOptions struct {
	AppID            string
	APKID            string
	Build            *protocol.Build
	CanInstall       bool
	CacheDir         string
	CacheBytes       int64
	AAPT2Path        string
	AllowedOrigins   []string
	DownloadTimeout  time.Duration
	DownloadUploaded func(context.Context, io.Writer) error
	BeforeInstall    func(context.Context) error
	Report           func(string)
}

func (s *Session) appPresent(ctx context.Context, appID string) (bool, error) {
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	output, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pm", "list", "packages", appID)
	if err != nil {
		return false, err
	}
	return installStatus(output, "package:"+appID), s.Verify(ctx)
}

func taskBuildPin(options TaskBuildOptions, delivery string) (string, string, error) {
	if !validApp(options.AppID) || (options.APKID != "" && options.Build != nil) {
		return "", "", ErrTaskArtifact
	}
	if options.Build == nil {
		if options.APKID != "" && !hashPattern.MatchString(options.APKID) {
			return "", "", ErrTaskArtifact
		}
		return options.APKID, "", nil
	}
	build := options.Build
	if build.InstallMode != "android_oss" || build.ClearData || build.Delivery != delivery {
		return "", "", ErrTaskBuildUnsupported
	}
	if !hashPattern.MatchString(build.FileHash) || !expectedVersionPattern.MatchString(build.ExpectedVersion) ||
		(build.InstallTimeoutMs != 0 && (build.InstallTimeoutMs < 10_000 || build.InstallTimeoutMs > 600_000)) {
		return "", "", ErrTaskArtifact
	}
	return build.FileHash, build.ExpectedVersion, nil
}

// EnsureTaskBuild checks the bound phone before using a downloaded artifact.
// A caller resuming an uncertain install or a later case must use CanInstall=false.
func (s *Session) EnsureTaskBuild(ctx context.Context, options TaskBuildOptions) error {
	hash, version, err := taskBuildPin(options, "runner")
	if err != nil {
		return err
	}
	if hash == "" {
		present, err := s.appPresent(ctx, options.AppID)
		if err != nil {
			return err
		}
		if !present {
			return ErrTaskAppMissing
		}
		return nil
	}
	state, err := s.InstalledAPK(ctx, options.AppID)
	if err != nil {
		return err
	}
	if state.Matches(hash, version) {
		return nil
	}
	if !options.CanInstall {
		return ErrTaskBuildMismatch
	}
	if options.BeforeInstall == nil {
		return errors.New("无法确认 APK 安装租约和执行检查点")
	}
	if options.Build != nil && !approvedLink(options.Build.OSSURL, options.AllowedOrigins) {
		return ErrTaskArtifact
	}

	var timeout time.Duration
	if options.Build != nil {
		timeout = time.Duration(options.Build.InstallTimeoutMs) * time.Millisecond
	}
	return s.installAPK(ctx, APKInstallOptions{
		AppID: options.AppID, SHA256: hash, ExpectedVersion: version,
		AAPT2Path: options.AAPT2Path, Timeout: timeout, Report: options.Report,
		BeforeInstall: func(ctx context.Context) error {
			if err := options.BeforeInstall(ctx); err != nil {
				return err
			}
			if options.Report != nil {
				options.Report("正在安装指定的测试版本。如手机弹出安装确认，请按提示操作。")
			}
			return nil
		},
	}, func(path string) error {
		return snapshotTaskAPK(ctx, options, hash, path)
	})
}

// A Runner has one shared APK cache. Release it once the install has its
// private verified copy, before invoking ADB or waiting for the phone.
var taskCacheWriter = make(chan struct{}, 1)

func snapshotTaskAPK(ctx context.Context, options TaskBuildOptions, hash, destination string) error {
	dir := options.CacheDir
	if dir != "" {
		select {
		case taskCacheWriter <- struct{}{}:
			defer func() { <-taskCacheWriter }()
		case <-ctx.Done():
			return ctx.Err()
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			return ErrTaskArtifact
		}
	} else {
		var err error
		dir, err = os.MkdirTemp("", "harness-task-apk-")
		if err != nil {
			return ErrTaskArtifact
		}
		defer os.RemoveAll(dir)
	}
	budget := options.CacheBytes
	if budget == 0 {
		budget = 1024 * mib
	}
	if budget < maxAPKBytes || budget > 16_384*mib {
		return ErrTaskArtifact
	}
	artifact := filepath.Join(dir, hash+".apk")
	reusable, err := verifiedArtifact(ctx, artifact, hash)
	if err != nil {
		return err
	}
	if !reusable {
		if err := removeInvalidArtifact(artifact); err != nil {
			return err
		}
		if options.Report != nil {
			options.Report("正在获取并校验任务 APK。")
		}
		if err := pruneTaskCache(dir, artifact, budget, maxAPKBytes); err != nil {
			return err
		}
		if err := acquireTaskArtifact(ctx, options, dir, artifact, hash); err != nil {
			return err
		}
	} else {
		now := time.Now()
		_ = os.Chtimes(artifact, now, now)
	}
	if err := pruneTaskCache(dir, artifact, budget, 0); err != nil {
		return err
	}
	return snapshotAPK(ctx, artifact, destination, hash)
}

func verifiedArtifact(ctx context.Context, path, hash string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, ErrTaskArtifact
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxAPKBytes {
		return false, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return false, ErrTaskArtifact
	}
	defer f.Close()
	digest := sha256.New()
	n, err := io.Copy(digest, io.LimitReader(guardedReader{ctx, f}, maxAPKBytes+1))
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if err != nil {
		return false, ErrTaskArtifact
	}
	return n == info.Size() && fmt.Sprintf("%x", digest.Sum(nil)) == hash, nil
}

type cacheFile struct {
	path string
	os.FileInfo
}

func removeInvalidArtifact(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || (!info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0) {
		return ErrTaskArtifact
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return ErrTaskArtifact
	}
	return nil
}

func pruneTaskCache(dir, protected string, budget, reserve int64) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ErrTaskArtifact
	}
	var purge []cacheFile
	total := reserve
	staleBefore := time.Now().Add(-24 * time.Hour)
	for _, entry := range entries {
		name := strings.TrimSuffix(entry.Name(), ".apk")
		partial := strings.HasPrefix(entry.Name(), ".task-apk-") && strings.HasSuffix(entry.Name(), ".part")
		if (!partial && (name == entry.Name() || !hashPattern.MatchString(name))) || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		if partial && info.ModTime().Before(staleBefore) {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return ErrTaskArtifact
			}
			continue
		}
		total += info.Size()
		if !partial && path != protected {
			purge = append(purge, cacheFile{path, info})
		}
	}
	sort.Slice(purge, func(i, j int) bool { return purge[i].ModTime().Before(purge[j].ModTime()) })
	for _, file := range purge {
		if total <= budget {
			break
		}
		if err := os.Remove(file.path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return ErrTaskArtifact
		}
		total -= file.Size()
	}
	if total > budget {
		return ErrTaskArtifact
	}
	return nil
}

type limitedAPKWriter struct {
	ctx      context.Context
	file     *os.File
	limit    int64
	written  int64
	overflow bool
}

func (w *limitedAPKWriter) Write(p []byte) (int, error) {
	if w.ctx.Err() != nil {
		return 0, w.ctx.Err()
	}
	if int64(len(p)) > w.limit-w.written {
		w.overflow = true
		return 0, ErrTaskArtifact
	}
	n, err := w.file.Write(p)
	w.written += int64(n)
	return n, err
}

func acquireTaskArtifact(ctx context.Context, options TaskBuildOptions, dir, artifact, hash string) error {
	downloadTimeout := options.DownloadTimeout
	if downloadTimeout <= 0 {
		downloadTimeout = 2 * time.Minute
	}
	if downloadTimeout > 10*time.Minute {
		downloadTimeout = 10 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	f, err := os.CreateTemp(dir, ".task-apk-*.part")
	if err != nil {
		return ErrTaskArtifact
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if options.Build != nil {
		request, closeClient := newOSSRequester()
		defer closeClient()
		err = downloadOSS(ctx, options.Build.OSSURL, options.AllowedOrigins, f, request)
	} else if options.DownloadUploaded != nil {
		writer := &limitedAPKWriter{ctx: ctx, file: f, limit: maxAPKBytes}
		err = options.DownloadUploaded(ctx, writer)
		if writer.overflow {
			err = ErrTaskArtifact
		}
	} else {
		err = ErrTaskArtifact
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || f.Close() != nil {
		return ErrTaskArtifact
	}
	verified, err := verifiedArtifact(ctx, f.Name(), hash)
	if err != nil {
		return err
	}
	if !verified || os.Rename(f.Name(), artifact) != nil {
		return ErrTaskArtifact
	}
	return nil
}

type ossRequester func(context.Context, *url.URL, http.Header) (*http.Response, error)

var blockedV4 = parsePrefixes(
	"0.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "168.63.129.16/32", "169.254.0.0/16",
	"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24",
	"203.0.113.0/24", "224.0.0.0/3",
)
var allowedV6 = parsePrefixes("2000::/3", "fc00::/7")
var blockedV6 = parsePrefixes("2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20", "fd00:ec2::254/128", "fd20:ce::254/128")

func parsePrefixes(values ...string) []netip.Prefix {
	result := make([]netip.Prefix, 0, len(values))
	for _, value := range values {
		result = append(result, netip.MustParsePrefix(value))
	}
	return result
}

func inPrefixes(address netip.Addr, prefixes []netip.Prefix) bool {
	for _, prefix := range prefixes {
		if prefix.Contains(address) {
			return true
		}
	}
	return false
}

func allowedOSSAddress(address netip.Addr) bool {
	address = address.Unmap().WithZone("")
	if address.Is4() {
		return !inPrefixes(address, blockedV4)
	}
	return address.Is6() && inPrefixes(address, allowedV6) && !inPrefixes(address, blockedV6)
}

func newOSSRequester() (ossRequester, func()) {
	dialer := net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		DisableCompression: true, DisableKeepAlives: true, TLSHandshakeTimeout: 10 * time.Second,
		ResponseHeaderTimeout: 25 * time.Second, MaxResponseHeaderBytes: 32 * 1024,
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, ErrTaskArtifact
			}
			addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, ErrTaskArtifact
			}
			for _, ip := range addresses {
				if !allowedOSSAddress(ip) {
					continue
				}
				// Dial the checked address directly. net/http still verifies the URL host in TLS.
				if connection, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port)); err == nil {
					return connection, nil
				}
			}
			return nil, ErrTaskArtifact
		},
	}
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	return func(ctx context.Context, target *url.URL, headers http.Header) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			return nil, ErrTaskArtifact
		}
		if headers != nil {
			req.Header = headers.Clone()
		}
		req.Header.Set("Accept-Encoding", "identity")
		return client.Do(req)
	}, transport.CloseIdleConnections
}

func ossURL(raw string, approved []string) (*url.URL, error) {
	if !approvedLink(raw, approved) {
		return nil, ErrTaskArtifact
	}
	parsed, _ := url.Parse(raw)
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	address, err := netip.ParseAddr(host)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || (err == nil && !allowedOSSAddress(address)) {
		return nil, ErrTaskArtifact
	}
	return parsed, nil
}

func artifactResponse(ctx context.Context, raw string, approved []string, request ossRequester) (*http.Response, *url.URL, error) {
	target, err := ossURL(raw, approved)
	if err != nil {
		return nil, nil, err
	}
	seen := map[string]bool{}
	for count := 0; count <= 4; count++ {
		if seen[target.String()] {
			break
		}
		seen[target.String()] = true
		result, err := request(ctx, target, nil)
		if err != nil || result == nil || result.Body == nil {
			return nil, nil, ErrTaskArtifact
		}
		switch result.StatusCode {
		case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
			location := result.Header.Get("Location")
			_ = result.Body.Close()
			next, err := target.Parse(location)
			if err != nil || location == "" {
				return nil, nil, ErrTaskArtifact
			}
			target, err = ossURL(next.String(), approved)
			if err != nil {
				return nil, nil, err
			}
		default:
			return result, target, nil
		}
	}
	return nil, nil, ErrTaskArtifact
}

func identityBody(res *http.Response) bool {
	encoding := res.Header.Get("Content-Encoding")
	return encoding == "" || strings.EqualFold(encoding, "identity")
}

func exactRange(res *http.Response, offset, length int64) bool {
	parts := contentRangePattern.FindStringSubmatch(res.Header.Get("Content-Range"))
	if len(parts) != 4 {
		return false
	}
	values := []int64{offset, length - 1, length}
	for i, want := range values {
		value, err := strconv.ParseInt(parts[i+1], 10, 64)
		if err != nil || value != want {
			return false
		}
	}
	return res.ContentLength == -1 || res.ContentLength == length-offset
}

func fullOSSBody(res *http.Response) bool {
	return res.StatusCode == http.StatusOK && identityBody(res) && res.ContentLength != 0 &&
		res.ContentLength <= maxAPKBytes && res.Header.Get("Content-Range") == ""
}

func copyPart(ctx context.Context, file *os.File, source io.Reader, limit int64) (int64, error) {
	writer := limitedAPKWriter{ctx: ctx, file: file, limit: limit}
	n, err := io.Copy(&writer, io.LimitReader(source, limit+1))
	if writer.overflow {
		return n, ErrTaskArtifact
	}
	return n, err
}

func downloadOSS(ctx context.Context, raw string, approved []string, file *os.File, request ossRequester) error {
	res, target, err := artifactResponse(ctx, raw, approved, request)
	if err != nil {
		return err
	}
	if !fullOSSBody(res) {
		_ = res.Body.Close()
		return ErrTaskArtifact
	}
	n, copyErr := copyPart(ctx, file, res.Body, maxAPKBytes)
	_ = res.Body.Close()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if copyErr == nil && n > 0 && n <= maxAPKBytes && (res.ContentLength == -1 || n == res.ContentLength) {
		return nil
	}
	etag := res.Header.Get("ETag")
	var network *net.OpError
	if n <= 0 || n >= res.ContentLength || !strongETagPattern.MatchString(etag) ||
		(copyErr != nil && !errors.Is(copyErr, io.ErrUnexpectedEOF) && !errors.As(copyErr, &network)) {
		return ErrTaskArtifact
	}
	// Resume only against the exact final resource supplying the strong validator.
	retry, err := request(ctx, target, http.Header{
		"Range": {"bytes=" + strconv.FormatInt(n, 10) + "-"}, "If-Match": {etag},
	})
	if err != nil || retry == nil || retry.Body == nil {
		return ErrTaskArtifact
	}
	defer retry.Body.Close()
	var maximum int64 = maxAPKBytes
	expected := retry.ContentLength
	switch {
	case retry.StatusCode == http.StatusPartialContent && identityBody(retry) && retry.Header.Get("ETag") == etag &&
		exactRange(retry, n, res.ContentLength):
		maximum, expected = res.ContentLength-n, res.ContentLength-n
	case fullOSSBody(retry):
		if file.Truncate(0) != nil {
			return ErrTaskArtifact
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return ErrTaskArtifact
		}
	default:
		return ErrTaskArtifact
	}
	size, err := copyPart(ctx, file, retry.Body, maximum)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || size <= 0 || size > maximum || (expected != -1 && size != expected) {
		return ErrTaskArtifact
	}
	return nil
}

// ClearVerifiedData runs only on an explicit first-case request. Bind the exact
// installed build and persist a write intent immediately before the device call.
func (s *Session) ClearVerifiedData(ctx context.Context, appID, hash, version string, authorize func(context.Context) error) error {
	if !validApp(appID) || !hashPattern.MatchString(hash) || !expectedVersionPattern.MatchString(version) || authorize == nil {
		return ErrTaskArtifact
	}
	installed, err := s.InstalledAPK(ctx, appID)
	if err != nil {
		return err
	}
	if !installed.Matches(hash, version) {
		return ErrTaskBuildMismatch
	}
	if err := authorize(ctx); err != nil {
		return err
	}
	if err := s.Verify(ctx); err != nil {
		return err
	}
	output, err := s.command(ctx, smallLimit, 15*time.Second, "shell", "pm", "clear", appID)
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(output)) != "Success" {
		return errors.New("手机未确认已清除指定测试应用的数据")
	}
	return s.Verify(ctx)
}
