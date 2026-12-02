//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -fblocks -fobjc-arc
#cgo LDFLAGS: -framework AppKit
#include <stdlib.h>
void HHMenuInit(void);
void HHMenuURL(const char*, int);
void HHMenuBinding(int);
void HHSetUpdateAction(const char*, int);
void HHMenuUpdate(const char*);
void HHMenuRun(void);
void HHMenuStop(void);
*/
import "C"
import (
	"context"
	"encoding/json"
	"fmt"
	"huahuo.dev/harness/runner/runner"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unsafe"
)

const agentLabel = "com.hangzhouchuda.huahuo-runner"

func init() { runtime.LockOSThread() }
func menuCommand(args []string) (bool, error) {
	exe, err := os.Executable()
	if err != nil {
		return false, nil
	}
	if (len(args) == 0 && filepath.Base(filepath.Dir(exe)) == "MacOS") || (len(args) == 1 && args[0] == "enable") {
		home, err := os.UserHomeDir()
		if err != nil {
			return true, err
		}
		domain := "gui/" + strconv.Itoa(os.Getuid())
		plist := filepath.Join(home, "Library", "LaunchAgents", agentLabel+".plist")
		command := func(args ...string) error { return exec.Command("/bin/launchctl", args...).Run() }
		if command("print", domain+"/"+agentLabel) != nil {
			if err := command("bootstrap", domain, plist); err != nil && command("print", domain+"/"+agentLabel) != nil {
				return true, fmt.Errorf("无法启用花火Harness 登录项，请检查系统设置中的登录项及后台活动：%w", err)
			}
		}
		if len(args) == 0 {
			path, err := bindingPath("")
			if err != nil {
				return true, err
			}
			return true, connectCurrentMac(path, func(message string) { log.Print(message) })
		}
		return true, nil
	}
	if len(args) != 1 || args[0] != "agent" {
		return false, nil
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return true, err
	}
	configPath := filepath.Join(base, agentLabel, "config.json")
	initial, err := os.Stat(exe)
	if err != nil {
		return true, err
	}
	C.HHMenuInit()
	done := make(chan error, 1)
	go func() {
		err := serveMenuAgent(exe, initial, configPath)
		done <- err
		C.HHMenuStop()
	}()
	C.HHMenuRun()
	return true, <-done
}

var menuUpdateClicks = make(chan struct{})

//export HHBindRunner
func HHBindRunner() {
	go func() {
		path, err := bindingPath("")
		if err == nil {
			err = connectCurrentMac(path, func(message string) {
				if p, ok := activeBinding(path, configuredTeam(path)); ok {
					showPendingBinding(p)
				} else {
					bindingAttention("绑定这台 Mac", message)
				}
			})
		}
		if err != nil {
			bindingAttention("绑定未完成", err.Error())
		}
	}()
}

func configuredTeam(path string) string {
	// readConfig fills a loopback default; an unbound file may contain only phone tools.
	var site struct {
		CloudURL string `json:"cloudUrl"`
	}
	if cfg, err := readConfig(path); err == nil {
		raw, err := os.ReadFile(path)
		if err == nil && json.Unmarshal(raw, &site) == nil && (cfg.Token != "" || site.CloudURL != "") {
			if origin, err := bindingOrigin(cfg.CloudURL); err == nil {
				return origin
			}
		}
	}
	return teamCloud
}
func connectCurrentMac(path string, notify func(string)) error {
	return connectCommand([]string{"--config", path, "--cloud", configuredTeam(path)}, notify)
}
func bindingAttention(title, hint string) {
	displayMenu(runner.MenuStatus{Mode: "attention", Badge: "!", Title: title, Hint: hint})
}
func menuOpenURL(url string, pending bool) {
	raw := C.CString(url)
	defer C.free(unsafe.Pointer(raw))
	var confirm C.int
	if pending {
		confirm = 1
	}
	C.HHMenuURL(raw, confirm)
}
func showPendingBinding(p pendingBinding) {
	bindingAttention("等待团队账号确认", p.hint())
	menuOpenURL(p.page(), true)
}

//export HHRefreshPendingBinding
func HHRefreshPendingBinding(wasPending C.int) {
	path, err := bindingPath("")
	if err != nil {
		return
	}
	if pending, ok := activeBinding(path, configuredTeam(path)); ok {
		showPendingBinding(pending)
	} else if wasPending != 0 {
		bindingAttention("正在核对绑定状态", "若还需确认，请重新发起绑定。")
		C.HHMenuBinding(1)
	}
}

//export HHCheckForUpdate
func HHCheckForUpdate() {
	select {
	case menuUpdateClicks <- struct{}{}:
	default:
	}
}

func displayUpdateAction(title string, enabled bool) {
	text := C.CString(title)
	defer C.free(unsafe.Pointer(text))
	var active C.int
	if enabled {
		active = 1
	}
	C.HHSetUpdateAction(text, active)
}

func displayMenu(view runner.MenuStatus) {
	data, err := json.Marshal(view)
	if err != nil {
		return
	}
	payload := C.CString(string(data))
	defer C.free(unsafe.Pointer(payload))
	C.HHMenuUpdate(payload)
}

func webDashboard(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.RawPath != "" || (u.Path != "" && u.Path != "/" && u.Path != "/admin") {
		return ""
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")) {
		return ""
	}
	u.Path = "/admin"
	u.Fragment = "devices"
	return u.String()
}

func serveMenuAgent(executable string, initial os.FileInfo, configPath string) error {
	attention := func(t, h string) { displayMenu(runner.MenuStatus{Mode: "attention", Badge: "!", Title: t, Hint: h}) }
	displayMenu(runner.MenuStatus{Mode: "idle", Title: "正在连接后台"})

	for {
		configFile, err := os.Stat(configPath)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		var cfg config
		if configFile != nil {
			cfg, err = readConfig(configPath)
		}
		if configFile == nil || err == nil && cfg.Token == "" {
			if p, ok := activeBinding(configPath, configuredTeam(configPath)); ok {
				showPendingBinding(p)
			} else {
				attention("这台 Mac 待绑定", "点「用团队账号绑定」并在浏览器确认这台 Mac。")
				C.HHMenuBinding(1)
			}
			time.Sleep(2 * time.Second)
			if installationChanged(executable, initial) {
				return nil
			}
			continue
		}
		if err == nil {
			dashboard := webDashboard(cfg.CloudURL)
			menuOpenURL(dashboard, false)
			monitor := runner.NewMenuMonitor(func(view runner.MenuStatus) {
				if view.BindingRejected {
					if p, ok := activeBinding(configPath, configuredTeam(configPath)); ok {
						showPendingBinding(p)
						return
					}
					C.HHMenuBinding(1)
				} else {
					menuOpenURL(dashboard, false)
				}
				displayMenu(view)
			})
			watch := func(ctx context.Context, stop context.CancelFunc, drain *runner.UpdateDrain) {
				go restartOnChange(ctx, stop, drain, executable, initial, configPath, configFile)
				go runMenuUpdates(ctx, stop, drain, executable, cfg, initial, configPath, configFile, menuUpdateClicks, displayUpdateAction)
			}
			err = executeMonitored([]string{"run", "--config", configPath}, monitor, watch)
			if err == nil {
				return nil
			}
		}
		log.Print(err)
		hint := "请在网页版后台打开「Runner 接入与更新」，按接入说明检查本机配置"
		if strings.Contains(err.Error(), "already uses this state directory") {
			hint = "已有执行器在运行，请待其空闲后退出旧启动方式"
		}
		attention("执行器暂未就绪", hint)
		time.Sleep(5 * time.Second)
		if installationChanged(executable, initial) {
			return nil
		}
	}
}

func installationChanged(path string, prior os.FileInfo) bool {
	next, err := os.Stat(path)
	return err == nil && (!os.SameFile(prior, next) || prior.Size() != next.Size() || !prior.ModTime().Equal(next.ModTime()))
}
func restartOnChange(ctx context.Context, stop context.CancelFunc, drain *runner.UpdateDrain, exe string, original os.FileInfo, cfgPath string, cfg os.FileInfo) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !installationChanged(exe, original) && !installationChanged(cfgPath, cfg) {
				continue
			}
			ready, release, ok := drain.Reserve()
			if !ok {
				continue
			}
			select {
			case <-ready:
				stop()
				<-ctx.Done()
			case <-ctx.Done():
			}
			release()
			return
		}
	}
}
