package main

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"huahuo.dev/harness/runner/protocol"
)

var (
	nodeIDPattern      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
	appIDPattern       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{1,199}$`)
	invalidTokenChar   = regexp.MustCompile(`[\s\p{Z}\p{C}]`)
	iosUDIDPattern     = regexp.MustCompile(`(?i)^(?:[0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{16})$`)
	wdaBundleIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{1,199}$`)
	pairCodePattern    = regexp.MustCompile(`^[0-9]{6}$`)
)

type runnerConfig struct {
	CloudURL                 string                      `json:"cloudUrl"`
	NodeID                   string                      `json:"nodeId"`
	Token                    string                      `json:"token"`
	StateDir                 string                      `json:"stateDir"`
	AndroidAppID             string                      `json:"androidAppId"`
	IOSAppID                 string                      `json:"iosAppId"`
	ADBPath                  string                      `json:"adbPath,omitempty"`
	AAPT2Path                string                      `json:"aapt2Path,omitempty"`
	AndroidOSSAllowedOrigins []string                    `json:"androidOssAllowedOrigins"`
	AndroidOSSCacheMiB       int64                       `json:"androidOssCacheMiB,omitempty"`
	IOSWDA                   map[string]string           `json:"iosWDA,omitempty"`
	IOSManagedWDA            map[string]managedWDAConfig `json:"iosManagedWDA,omitempty"`
	EmulatorID               string                      `json:"androidEmulatorId,omitempty"`
	Screenshots              bool                        `json:"allowScreenshots,omitempty"`
	VisionRecovery           *bool                       `json:"visionRecovery,omitempty"`
	DesktopUpdateTeamID      string                      `json:"desktopUpdateTeamId,omitempty"`
	AndroidWirelessHardware  []string                    `json:"androidWirelessHardware,omitempty"`
	AndroidWirelessPairs     []wirelessPairConfig        `json:"androidWirelessPairs,omitempty"`
}

type wirelessPairConfig struct {
	HardwareHash string `json:"hardwareHash"`
	Endpoint     string `json:"endpoint"`
}

type managedWDAConfig struct {
	SignedAppPath    string `json:"signedAppPath,omitempty"`
	BundleID         string `json:"bundleId"`
	UITargetBundleID string `json:"uiTargetBundleId,omitempty"`
	StartupTimeoutMS int64  `json:"startupTimeoutMs,omitempty"`
}

type managedWDAChange struct {
	UDID   string `json:"udid"`
	Remove bool   `json:"remove,omitempty"`
	managedWDAConfig
}

type settingsInput struct {
	AndroidOSSAllowedOrigins []string `json:"androidOssAllowedOrigins"`
	CloudURL                 string   `json:"cloudUrl"`
	NodeID                   string   `json:"nodeId"`
	Token                    string   `json:"token"`
	AndroidAppID             string   `json:"androidAppId"`
	IOSAppID                 string   `json:"iosAppId"`
}

type publicSettings struct {
	AndroidOSSAllowedOrigins []string `json:"androidOssAllowedOrigins,omitempty"`
	CloudURL                 string   `json:"cloudUrl"`
	NodeID                   string   `json:"nodeId"`
	HasToken                 bool     `json:"hasToken"`
	AndroidAppID             string   `json:"androidAppId"`
	IOSAppID                 string   `json:"iosAppId"`
}

func (c runnerConfig) public() publicSettings {
	origins, _ := androidDownloadOrigins(c.AndroidOSSAllowedOrigins)
	return publicSettings{CloudURL: c.CloudURL, NodeID: c.NodeID, HasToken: c.Token != "",
		AndroidAppID: c.AndroidAppID, IOSAppID: c.IOSAppID, AndroidOSSAllowedOrigins: origins}
}

func validateCloud(value string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(value))
	if err != nil || len(value) > 2048 || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" || (u.Path != "" && u.Path != "/" && u.Path != "/admin") {
		return "", errors.New("请填写云端 HTTPS 地址，例如 https://qa.example.com。")
	}
	switch u.Scheme {
	case "https":
	case "http":
		if u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" && u.Hostname() != "::1" {
			return "", errors.New("云端地址需要 HTTPS。HTTP 仅适用于本机开发。")
		}
	default:
		return "", errors.New("云端地址需要 HTTPS。")
	}
	if port := u.Port(); port != "" {
		value, err := strconv.Atoi(port)
		if err != nil || value < 1 || value > 65535 {
			return "", errors.New("云端地址端口无效。")
		}
	}
	u.Path = ""
	return u.String(), nil
}

// Return only explicit HTTPS origins. Never echo a rejected URL, which may contain credentials.
func androidDownloadOrigins(values []string) ([]string, error) {
	origins := make([]string, 0, len(values))
	var invalid error
	for _, entry := range values {
		entry = strings.TrimSpace(entry)
		u, err := url.Parse(entry)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Opaque != "" ||
			u.RawQuery != "" || u.ForceQuery || strings.ContainsAny(entry, "*\\#") || u.RawPath != "" ||
			(u.Path != "" && u.Path != "/") || strings.HasSuffix(u.Host, ":") {
			invalid = errors.New("Android 下载来源需要完整的 HTTPS 域名，可指定端口。请移除文件路径、查询参数和通配符。")
			continue
		}
		if port := u.Port(); port != "" {
			number, err := strconv.Atoi(port)
			if err != nil || number < 1 || number > 65535 {
				invalid = errors.New("Android 下载来源的端口必须在 1 到 65535 之间。")
				continue
			}
		}
		origin := "https://" + strings.ToLower(u.Host)
		if !slices.Contains(origins, origin) {
			origins = append(origins, origin)
		}
	}
	return origins, invalid
}

func validRunnerToken(value string) bool {
	length := utf8.RuneCountInString(value)
	return length >= 32 && length <= 512 && !invalidTokenChar.MatchString(value)
}

func configure(prior runnerConfig, input settingsInput, settingsDir string) (runnerConfig, error) {
	cloudURL, err := validateCloud(input.CloudURL)
	if err != nil {
		return runnerConfig{}, err
	}
	if input.Token == "" && prior.Token != "" && prior.CloudURL != cloudURL {
		return runnerConfig{}, errors.New("切换云端地址时，请重新输入分配给这台 Mac 的执行器令牌。")
	}
	if !nodeIDPattern.MatchString(input.NodeID) {
		return runnerConfig{}, errors.New("节点 ID 格式无效。")
	}
	token := prior.Token
	if input.Token != "" {
		token = input.Token
	}
	if !validRunnerToken(token) {
		return runnerConfig{}, errors.New("请输入团队提供的执行器令牌。")
	}
	android := input.AndroidAppID
	if android == "" {
		android = protocol.DefaultAndroidAppID
	}
	ios := input.IOSAppID
	if ios == "" {
		ios = protocol.DefaultIOSAppID
	}
	if !appIDPattern.MatchString(android) || !appIDPattern.MatchString(ios) {
		return runnerConfig{}, errors.New("应用标识格式无效。")
	}
	// An omitted field preserves the current list. An explicit empty array disables these sources.
	if input.AndroidOSSAllowedOrigins != nil {
		origins, err := androidDownloadOrigins(input.AndroidOSSAllowedOrigins)
		if err != nil {
			return runnerConfig{}, err
		}
		prior.AndroidOSSAllowedOrigins = origins
	}
	prior.CloudURL, prior.NodeID, prior.Token, prior.AndroidAppID, prior.IOSAppID = cloudURL, input.NodeID, token, android, ios
	if prior.StateDir == "" {
		prior.StateDir = filepath.Join(settingsDir, "runner-state")
	}
	return prior, nil
}

func readConfig(path string) (runnerConfig, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return runnerConfig{AndroidAppID: protocol.DefaultAndroidAppID, IOSAppID: protocol.DefaultIOSAppID}, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return runnerConfig{}, errors.New("无法读取私有执行器配置。请检查配置文件权限。")
	}
	file, err := os.Open(path)
	if err != nil {
		return runnerConfig{}, errors.New("无法打开执行器配置。")
	}
	defer file.Close()
	var config runnerConfig
	if err := json.NewDecoder(io.LimitReader(file, 32_769)).Decode(&config); err != nil {
		return runnerConfig{}, errors.New("执行器配置无法解析。")
	}
	return config, nil
}

func saveConfig(path string, config runnerConfig) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, "runner-config-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := json.NewEncoder(file).Encode(config); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func localDeviceAddress(value string) (string, error) {
	host, portText, err := net.SplitHostPort(strings.TrimSpace(value))
	if err != nil {
		return "", errors.New("请输入手机无线调试页面显示的地址和端口。")
	}
	addr, err := netip.ParseAddr(host)
	port, portErr := strconv.ParseUint(portText, 10, 16)
	if err != nil || portErr != nil || port == 0 || addr.Zone() != "" ||
		!(addr.IsPrivate() || addr.IsLinkLocalUnicast()) || addr.Is4In6() {
		return "", errors.New("请输入手机显示的局域网 IP 地址和端口。")
	}
	return net.JoinHostPort(addr.String(), strconv.FormatUint(port, 10)), nil
}

func normalizeIOSUDID(udid string) (string, error) {
	udid = strings.ToLower(strings.TrimSpace(udid))
	if !iosUDIDPattern.MatchString(udid) {
		return "", errors.New("请从设备列表选一台 iPhone，或填写完整的设备 UDID。")
	}
	return udid, nil
}

func changeWDA(config *runnerConfig, udid, address string) error {
	udid, err := normalizeIOSUDID(udid)
	if err != nil {
		return err
	}
	address = strings.TrimSpace(address)
	if address != "" {
		u, err := url.Parse(address)
		if err != nil || len(address) > 512 || (u.Scheme != "http" && u.Scheme != "https") ||
			u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" ||
			(u.Path != "" && u.Path != "/") {
			return errors.New("请输入本机或局域网的 WDA URL。")
		}
		ip, err := netip.ParseAddr(u.Hostname())
		port, portErr := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || ip.Zone() != "" || ip.Is4In6() || !(ip.IsPrivate() || ip.IsLoopback()) || portErr != nil || port == 0 {
			return errors.New("WDA 地址需要包含本机或局域网 IP 和端口。")
		}
		u.Path = ""
		address = u.String()
	}
	if config.IOSWDA == nil {
		config.IOSWDA = make(map[string]string)
	}
	for id := range config.IOSWDA {
		if strings.EqualFold(id, udid) {
			delete(config.IOSWDA, id)
		}
	}
	if address != "" {
		config.IOSWDA[udid] = address
	}
	return nil
}

func changeManagedWDA(config *runnerConfig, input managedWDAChange) error {
	udid, err := normalizeIOSUDID(input.UDID)
	if err != nil {
		return err
	}
	options := input.managedWDAConfig
	options.SignedAppPath = "" // Only the local onboarding configuration selects an installation source.
	if !input.Remove {
		options.BundleID = strings.TrimSpace(options.BundleID)
		if !wdaBundleIDPattern.MatchString(options.BundleID) || !strings.HasSuffix(options.BundleID, ".xctrunner") {
			return errors.New("请输入该 iPhone 已安装的签名 .xctrunner Bundle ID。")
		}
		options.UITargetBundleID = strings.TrimSpace(options.UITargetBundleID)
		if options.UITargetBundleID != "" && !wdaBundleIDPattern.MatchString(options.UITargetBundleID) {
			return errors.New("UI 测试目标的 Bundle ID 格式无效。")
		}
		if options.StartupTimeoutMS < 0 || options.StartupTimeoutMS > 120_000 {
			return errors.New("WDA 启动等待时间不能超过 120 秒。")
		}
	}
	for id, previous := range config.IOSManagedWDA {
		if strings.EqualFold(id, udid) {
			if options.BundleID == previous.BundleID && options.SignedAppPath == "" {
				options.SignedAppPath = previous.SignedAppPath
			}
			delete(config.IOSManagedWDA, id)
		}
	}
	if !input.Remove {
		if config.IOSManagedWDA == nil {
			config.IOSManagedWDA = make(map[string]managedWDAConfig)
		}
		config.IOSManagedWDA[udid] = options
	}
	return nil
}
