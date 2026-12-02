//go:build darwin && cgo

// Package macpkg validates the same installer layout on the publishing Mac and on the receiving Mac.
package macpkg

import (
	"bytes"
	"context"
	"debug/macho"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const selfUpdateApp = "花火 Runner.app"
const desktopPackageID = "com.hangzhouchuda.huahuo-runner.pkg"
const desktopAppID = "com.hangzhouchuda.huahuo-runner"

var updateVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

func Expand(ctx context.Context, path, target, version, arch string, expectedAgent []byte) (string, error) {
	if _, err := ToolOutput(ctx, "/usr/sbin/pkgutil", "--expand-full", path, target); err != nil {
		return "", errors.New("无法展开已验证的 Runner 安装包。")
	}
	component := target
	entries, err := os.ReadDir(target)
	if err != nil {
		return "", err
	}
	if len(entries) == 2 && entries[0].Name() == "Distribution" && entries[0].Type().IsRegular() &&
		entries[1].Name() == "Runner.pkg" && entries[1].IsDir() {
		dist, err := os.Open(filepath.Join(target, "Distribution"))
		if err != nil {
			return "", err
		}
		raw, err := io.ReadAll(io.LimitReader(dist, (64<<10)+1))
		dist.Close()
		if err != nil || len(raw) > 64<<10 || !MatchesDistribution(raw, version, arch) {
			return "", errors.New("安装器包含不受支持的选项、脚本或外部组件。")
		}
		component = filepath.Join(target, "Runner.pkg")
	}
	bundle := filepath.Join(component, "Payload", selfUpdateApp)
	agentBundle := filepath.Join(component, "Payload", "Applications", selfUpdateApp)
	if _, err := os.Lstat(agentBundle); err == nil {
		if err := checkLoginAgentPayload(component, expectedAgent); err != nil {
			return "", err
		}
		bundle = agentBundle
	} else if err := CheckLegacyPayload(component); err != nil {
		return "", err
	}
	meta, err := os.Open(filepath.Join(component, "PackageInfo"))
	if err != nil {
		return "", err
	}
	defer meta.Close()
	raw, err := io.ReadAll(io.LimitReader(meta, (64<<10)+1))
	if err != nil || len(raw) > 64<<10 || !MatchesComponent(raw, version, bundle == agentBundle) {
		return "", errors.New("更新安装包的标识或版本与发布信息不匹配。")
	}
	header, err := macho.Open(filepath.Join(bundle, "Contents/MacOS/HuahuoRunner"))
	if err != nil {
		return "", errors.New("无法读取更新程序架构。")
	}
	defer header.Close()
	if header.Magic != macho.Magic64 || !((arch == "arm64" && header.Cpu == macho.CpuArm64) ||
		(arch == "amd64" && header.Cpu == macho.CpuAmd64)) {
		return "", errors.New("更新安装包的程序架构与此 Mac 不匹配。")
	}
	return bundle, nil
}

// Productbuild adds size and bundle metadata. Every executable expression,
// script, additional destination or network package reference is out of scope.
func MatchesDistribution(data []byte, version, architecture string) bool {
	arch := map[string]string{"arm64": "arm64", "amd64": "x86_64"}[architecture]
	if arch == "" || !updateVersionPattern.MatchString(version) {
		return false
	}
	allowed := map[string]map[string]string{
		"installer-gui-script": {"minSpecVersion": "2"}, "title": {},
		"domains":         {"enable_anywhere": "false", "enable_currentUserHome": "true", "enable_localSystem": "true"},
		"options":         {"customize": "never", "require-scripts": "false", "hostArchitectures": arch},
		"choices-outline": {}, "line": {"choice": "runner"}, "choice": {"id": "runner", "visible": "false"},
		"pkg-ref":        {"id": desktopPackageID, "version": version, "installKBytes": "#number", "updateKBytes": "#number"},
		"bundle-version": {}, "bundle": {"CFBundleShortVersionString": version, "CFBundleVersion": version, "id": desktopAppID, "path": selfUpdateApp},
	}
	counts := make(map[string]int)
	pkgRefs := 0
	parents := map[string]string{
		"installer-gui-script": "", "title": "installer-gui-script", "domains": "installer-gui-script",
		"options": "installer-gui-script", "choices-outline": "installer-gui-script", "line": "choices-outline",
		"choice": "installer-gui-script", "pkg-ref": "installer-gui-script", "bundle-version": "pkg-ref", "bundle": "bundle-version",
	}
	stack := []string{""}
	d := xml.NewDecoder(bytes.NewReader(data))
	for {
		token, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return false
		}
		switch v := token.(type) {
		case xml.StartElement:
			current := v.Name.Local
			parent := stack[len(stack)-1]
			expected, ok := allowed[current]
			if !ok || v.Name.Space != "" || (parents[current] != parent && !(current == "pkg-ref" && parent == "choice")) {
				return false
			}
			counts[current]++
			stack = append(stack, current)
			if current != "pkg-ref" && len(v.Attr) != len(expected) {
				return false
			}
			attrs := make(map[string]bool)
			for _, a := range v.Attr {
				want, ok := expected[a.Name.Local]
				if current == "domains" && a.Name.Local == "enable_localSystem" && a.Value == "false" {
					want = "false"
				}
				if current == "bundle" && a.Name.Local == "path" && a.Value == "Applications/"+selfUpdateApp {
					want = a.Value
				}
				if !ok || a.Name.Space != "" || attrs[a.Name.Local] {
					return false
				}
				attrs[a.Name.Local] = true
				if want == "#number" {
					if _, err := strconv.ParseUint(a.Value, 10, 32); err != nil {
						return false
					}
				} else if a.Value != want {
					return false
				}
			}
			if current == "pkg-ref" && !attrs["id"] {
				return false
			}
		case xml.EndElement:
			stack = stack[:len(stack)-1]
		case xml.CharData:
			current := stack[len(stack)-1]
			switch strings.TrimSpace(string(v)) {
			case "":
			case "#Runner.pkg":
				if current != "pkg-ref" || stack[len(stack)-2] != "installer-gui-script" {
					return false
				}
				pkgRefs++
			case "花火 Runner", "花火Harness":
				if current != "title" {
					return false
				}
			default:
				return false
			}
		case xml.ProcInst:
			if v.Target != "xml" || len(stack) != 1 || counts["installer-gui-script"] != 0 {
				return false
			}
		case xml.Comment:
		default:
			return false
		}
	}
	for name := range allowed {
		if name != "pkg-ref" && counts[name] != 1 {
			return false
		}
	}
	return pkgRefs == 1 && counts["pkg-ref"] == 3
}

func MatchesComponent(raw []byte, version string, agent bool) bool {
	location := "/Applications"
	if agent {
		location = "/"
	}
	var info struct {
		XMLName  xml.Name `xml:"pkg-info"`
		ID       string   `xml:"identifier,attr"`
		Version  string   `xml:"version,attr"`
		Location string   `xml:"install-location,attr"`
		Bundles  []struct {
			ID      string `xml:"id,attr"`
			Version string `xml:"CFBundleShortVersionString,attr"`
			Build   string `xml:"CFBundleVersion,attr"`
		} `xml:"bundle"`
	}
	parser := xml.NewDecoder(bytes.NewReader(raw))
	if err := parser.Decode(&info); err != nil || info.ID != desktopPackageID ||
		info.Version != version || info.Location != location || len(info.Bundles) != 1 {
		return false
	}
	for {
		token, err := parser.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		whitespace, ok := token.(xml.CharData)
		if err != nil || !ok || len(bytes.TrimSpace(whitespace)) != 0 {
			return false
		}
	}
	bundle := info.Bundles[0]
	return bundle.ID == desktopAppID && bundle.Version == version && bundle.Build == version
}

func ToolOutput(ctx context.Context, path string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = []string{"LC_ALL=C"}
	output, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil, errors.New("无法运行 macOS 更新验证工具。")
	}
	const limit = 64 << 10
	raw, readErr := io.ReadAll(io.LimitReader(output, limit+1))
	if readErr != nil || len(raw) > limit {
		cancel()
		_ = cmd.Wait()
		return nil, errors.New("macOS 更新验证工具输出无效。")
	}
	if err := cmd.Wait(); err != nil {
		return nil, errors.New("macOS 更新验证工具未通过。")
	}
	return raw, nil
}

func CheckLegacyPayload(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	if len(entries) != 3 || entries[0].Name() != "Bom" || !entries[0].Type().IsRegular() || entries[1].Name() != "PackageInfo" || !entries[1].Type().IsRegular() || entries[2].Name() != "Payload" || !entries[2].IsDir() {
		return errors.New("此安装包需要 Installer 处理额外组件。")
	}
	entries, err = os.ReadDir(filepath.Join(dir, "Payload"))
	if err != nil || len(entries) != 1 || entries[0].Name() != selfUpdateApp || !entries[0].IsDir() {
		return errors.New("安装包的应用目录结构不匹配。")
	}
	return nil
}

func checkLoginAgentPayload(component string, expectedAgent []byte) error {
	// Only the app and this exact per-user launchd entry may be installed.
	expected := map[string][]string{
		".":                            {"Bom", "PackageInfo", "Payload"},
		"Payload":                      {"Applications", "Library"},
		"Payload/Applications":         {selfUpdateApp},
		"Payload/Library":              {"LaunchAgents"},
		"Payload/Library/LaunchAgents": {"com.hangzhouchuda.huahuo-runner.plist"},
	}
	for path, names := range expected {
		items, err := os.ReadDir(filepath.Join(component, path))
		if err != nil || len(items) != len(names) {
			return errors.New("unexpected login agent package payload")
		}
		for i, item := range items {
			if item.Name() != names[i] || item.Type()&os.ModeSymlink != 0 {
				return errors.New("unexpected file in login agent package")
			}
		}
	}
	plist := filepath.Join(component, "Payload/Library/LaunchAgents/com.hangzhouchuda.huahuo-runner.plist")
	raw, err := os.ReadFile(plist)
	if err != nil || !bytes.Equal(raw, expectedAgent) {
		return errors.New("unexpected launch agent definition")
	}
	return nil
}
