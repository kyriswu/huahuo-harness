package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	desktopReleasePath     = "/api/harness/v1/runner/desktop-release"
	desktopReleaseMaxBytes = 128 << 20
	desktopUpdateInterval  = 6 * time.Hour
	desktopUpdateTimeout   = 3 * time.Minute
)

var (
	updateTeamIDPattern   = regexp.MustCompile(`^[A-Z0-9]{10}$`)
	updateVersionPattern  = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)
	updateSHA256Pattern   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	updateFilenamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,121}\.pkg$`)
	updateCachePattern    = regexp.MustCompile(`^release-(arm64|amd64)-[0-9.]+-[0-9a-f]{64}\.pkg$`)
)

// Set only by the signed distribution build. Internal previews require an explicit pin.
var distributionTeamID string

func updateTeam(config runnerConfig) string {
	if config.DesktopUpdateTeamID != "" {
		return config.DesktopUpdateTeamID
	}
	return distributionTeamID
}

type desktopRelease struct {
	Version  string `json:"version"`
	Arch     string `json:"arch"`
	SHA256   string `json:"sha256"`
	Size     int64  `json:"size"`
	Filename string `json:"filename"`
}

type desktopUpdateSource struct {
	origin string
	nodeID string
	token  string
	teamID string
}

type stagedDesktopRelease struct {
	release desktopRelease
	source  desktopUpdateSource
	path    string
}

type desktopUpdater struct {
	configPath string
	cacheDir   string
	version    string
	arch       string
	client     *http.Client
	requests   chan desktopUpdateRequest
	offered    atomic.Pointer[stagedDesktopRelease]
	verify     func(context.Context, string, string, desktopRelease) error
	open       func(context.Context, string) error
	automatic  bool
	install    func(context.Context, *stagedDesktopRelease, func(string)) error
}

func newDesktopUpdater(configPath, version, arch string) *desktopUpdater {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &desktopUpdater{
		configPath: configPath, cacheDir: filepath.Join(filepath.Dir(configPath), "desktop-updates"),
		version: version, arch: arch, requests: make(chan desktopUpdateRequest, 1),
		client: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
		verify: verifyDesktopPackage, open: openDesktopInstaller,
	}
}

type desktopUpdateRequest struct {
	open *stagedDesktopRelease
}

func (u *desktopUpdater) request() {
	u.enqueue(desktopUpdateRequest{})
}

func (u *desktopUpdater) requestOpen() {
	if release := u.offered.Load(); release != nil {
		u.enqueue(desktopUpdateRequest{open: release})
	}
}

func (u *desktopUpdater) enqueue(request desktopUpdateRequest) {
	select {
	case u.requests <- request:
	default:
	}
}

func (u *desktopUpdater) run(ctx context.Context, feedback func(label string, checking bool, version string), notice func(string)) {
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	var announced string
	var openedPath string
	for ctx.Err() == nil {
		var requested desktopUpdateRequest
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case requested = <-u.requests:
		}
		u.offered.Store(nil)
		feedback("正在检查 Runner 更新…", true, "")
		staged, err := u.check(ctx, openedPath)
		if ctx.Err() != nil {
			return
		}
		timer.Reset(desktopUpdateInterval)
		switch {
		case err != nil:
			feedback("Runner 更新检查未完成，点此重试", false, "")
		case staged == nil:
			feedback("当前没有可用更新，点此检查", false, "")
		default:
			label := "检查 Runner 更新"
			explicit := requested.open != nil && *requested.open == *staged
			auto := u.automatic && requested.open == nil && !u.attempted(staged.release)
			if u.install != nil && (auto || explicit) {
				progress := func(message string) { feedback(message, true, "") }
				if err := u.install(ctx, staged, progress); errors.Is(err, errUpdateHandedOff) || ctx.Err() != nil {
					return
				} else if err != nil {
					label = err.Error()
				} else {
					openedPath = staged.path
				}
			} else if explicit && u.install == nil {
				if err := u.open(ctx, staged.path); err != nil {
					label = "无法打开 Installer，点此检查 Runner 更新"
				} else {
					openedPath = staged.path
				}
			} else if u.automatic && u.attempted(staged.release) {
				label = "此版本已尝试更新，可从菜单手动重试"
			}
			u.offered.Store(staged)
			feedback(label, false, staged.release.Version)
			if staged.release.SHA256 != announced {
				notice(staged.release.Version)
				announced = staged.release.SHA256
			}
		}
	}
}

func (u *desktopUpdater) source() (desktopUpdateSource, error) {
	config, err := readConfig(u.configPath)
	if err != nil {
		return desktopUpdateSource{}, err
	}
	team := updateTeam(config)
	if team == "" {
		return desktopUpdateSource{}, nil
	}
	origin, err := validateCloud(config.CloudURL)
	if err != nil || !strings.HasPrefix(origin, "https://") ||
		!updateTeamIDPattern.MatchString(team) ||
		!nodeIDPattern.MatchString(config.NodeID) || !validRunnerToken(config.Token) {
		return desktopUpdateSource{}, errors.New("本机更新配置无效。")
	}
	return desktopUpdateSource{origin: origin, nodeID: config.NodeID, token: config.Token, teamID: team}, nil
}

func (u *desktopUpdater) check(parent context.Context, openedPath string) (*stagedDesktopRelease, error) {
	ctx, cancel := context.WithTimeout(parent, desktopUpdateTimeout)
	defer cancel()
	source, err := u.source()
	if err != nil || source.teamID == "" {
		return nil, err
	}
	if !updateVersionPattern.MatchString(u.version) || (u.arch != "arm64" && u.arch != "amd64") {
		return nil, errors.New("当前 Runner 版本或架构无效。")
	}
	release, err := u.release(ctx, source)
	if err != nil || release == nil {
		return nil, err
	}
	path, err := u.cache(ctx, source, *release, openedPath)
	if err != nil {
		return nil, err
	}
	if current, err := u.source(); err != nil || current != source {
		return nil, errors.New("本机更新配置已变更。")
	}
	return &stagedDesktopRelease{release: *release, source: source, path: path}, nil
}

func (u *desktopUpdater) release(ctx context.Context, source desktopUpdateSource) (*desktopRelease, error) {
	response, err := u.get(ctx, source, desktopReleasePath, url.Values{"arch": {u.arch}}, "application/json")
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNoContent {
		return nil, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, errors.New("云端更新查询未成功。")
	}
	const metadataLimit = 4096
	raw, err := io.ReadAll(io.LimitReader(response.Body, metadataLimit+1))
	var release desktopRelease
	if err != nil || len(raw) > metadataLimit || json.Unmarshal(raw, &release) != nil ||
		!updateVersionPattern.MatchString(release.Version) || release.Arch != u.arch ||
		!updateSHA256Pattern.MatchString(release.SHA256) || !updateFilenamePattern.MatchString(release.Filename) ||
		release.Size < 5 || release.Size > desktopReleaseMaxBytes {
		return nil, errors.New("云端更新信息无效。")
	}
	if !desktopVersionNewer(release.Version, u.version) {
		return nil, nil
	}
	return &release, nil
}

func desktopVersionNewer(candidate, current string) bool {
	newParts := strings.Split(candidate, ".")
	currentParts := strings.Split(current, ".")
	for index, part := range newParts {
		got, _ := strconv.Atoi(part)
		have, _ := strconv.Atoi(currentParts[index])
		if got != have {
			return got > have
		}
	}
	return false
}

func (u *desktopUpdater) get(ctx context.Context, source desktopUpdateSource, path string, query url.Values, accept string) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, source.origin+path+"?"+query.Encode(), nil)
	if err != nil {
		return nil, errors.New("无法构建云端更新请求。")
	}
	request.Header.Set("Accept", accept)
	request.Header.Set("Accept-Encoding", "identity")
	request.Header.Set("Authorization", "Bearer "+source.token)
	request.Header.Set("X-Harness-Runner-Node", source.nodeID)
	response, err := u.client.Do(request)
	if err != nil {
		return nil, errors.New("暂时无法连接云端更新。")
	}
	return response, nil
}

func (u *desktopUpdater) cache(ctx context.Context, source desktopUpdateSource, release desktopRelease, openedPath string) (string, error) {
	if err := os.MkdirAll(u.cacheDir, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(u.cacheDir)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("更新缓存目录不是私有目录。")
	}
	path := filepath.Join(u.cacheDir, "release-"+release.Arch+"-"+release.Version+"-"+release.SHA256+".pkg")
	if err := u.pruneCache(path, openedPath); err != nil {
		return "", err
	}
	if matchingUpdateFile(path, release) {
		if err := u.verify(ctx, path, source.teamID, release); err != nil {
			return "", err
		}
		return path, nil
	}
	if path == openedPath {
		return "", errors.New("已打开的更新缓存已变更。")
	}
	response, err := u.get(ctx, source, desktopReleasePath+"/package",
		url.Values{"arch": {release.Arch}, "version": {release.Version}}, "application/octet-stream")
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || (response.ContentLength >= 0 && response.ContentLength != release.Size) {
		return "", errors.New("云端更新安装包不可用。")
	}
	file, err := os.CreateTemp(u.cacheDir, ".download-*.pkg")
	if err != nil {
		return "", err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := copyUpdatePackage(file, response.Body, release); err != nil {
		return "", err
	}
	if err := file.Sync(); err != nil {
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if err := u.verify(ctx, file.Name(), source.teamID, release); err != nil {
		return "", err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return "", err
	}
	return path, nil
}

func (u *desktopUpdater) pruneCache(keep, opened string) error {
	entries, err := os.ReadDir(u.cacheDir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		incomplete := strings.HasPrefix(name, ".download-") && strings.HasSuffix(name, ".pkg")
		if !updateCachePattern.MatchString(name) && !incomplete {
			continue
		}
		path := filepath.Join(u.cacheDir, name)
		if path != keep && path != opened {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}

func copyUpdatePackage(output io.Writer, input io.Reader, release desktopRelease) error {
	limited := io.LimitReader(input, release.Size+1)
	var header [4]byte
	if _, err := io.ReadFull(limited, header[:]); err != nil || string(header[:]) != "xar!" {
		return errors.New("更新文件不是 macOS 安装包。")
	}
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(output, hash), io.MultiReader(bytes.NewReader(header[:]), limited))
	if err != nil || size != release.Size || hex.EncodeToString(hash.Sum(nil)) != release.SHA256 {
		return errors.New("更新安装包的大小或 SHA-256 校验失败。")
	}
	return nil
}

func matchingUpdateFile(path string, release desktopRelease) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() != release.Size {
		return false
	}
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	opened, err := file.Stat()
	return err == nil && os.SameFile(info, opened) && copyUpdatePackage(io.Discard, file, release) == nil
}
