package main

import (
	"context"
	"flag"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func main() {
	if handled, code := runDesktopRelaunchHelper(os.Args[1:]); handled {
		os.Exit(code)
	}
	if len(os.Args) > 1 && (os.Args[1] == "--prepare-release" || os.Args[1] == "--prepare-preview") {
		if err := runPrepareDesktopRelease(os.Args[1], os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == desktopViewChildFlag {
		if err := runDesktopViews(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	configFlag := flag.String("config", "", "private runner configuration")
	runnerFlag := flag.String("runner", "", "companion location for local development")
	flag.Parse()
	if err := launch(*configFlag, *runnerFlag); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func launch(configPath, runnerPath string) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	ack := initDesktopRelaunchAck()
	if ack == nil && selfUpdateHandoffActive(executable) {
		return nil
	}
	if configPath == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		configPath = filepath.Join(base, "com.hangzhouchuda.huahuo-runner", "config.json")
	}
	configPath, err = filepath.Abs(configPath)
	if err != nil {
		return err
	}
	if runnerPath == "" {
		runnerPath = bundledTool(executable, "runner-go")
	}
	if runnerPath != "" {
		runnerPath, err = filepath.Abs(runnerPath)
		if err != nil {
			return err
		}
	}

	runner := &supervisor{
		path: runnerPath, configPath: configPath, defaultADB: findADB(executable), updateReserved: ack != nil,
		onExit: func() { notify("花火 Runner", "执行器自动恢复失败。请打开本机设置查看原因。") },
	}
	handler, err := newLocalUI(runner)
	if err != nil {
		return err
	}
	views := &desktopViews{executable: executable, settings: handler}
	config, configErr := readConfig(configPath)
	// Wails development servers must never replace the local authorization surface.
	_ = os.Unsetenv("FRONTEND_DEVSERVER_URL")
	updateContext, cancelUpdates := context.WithCancel(context.Background())
	defer cancelUpdates()
	app := application.New(application.Options{
		Name: "花火 Runner",
		Mac: application.MacOptions{
			ActivationPolicy: application.ActivationPolicyAccessory,
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
		OnShutdown: func() {
			cancelUpdates()
			views.stop()
			runner.stop()
		},
		SingleInstance: &application.SingleInstanceOptions{UniqueID: "com.hangzhouchuda.huahuo-runner"},
	})
	showWindow := func(command viewCommand) {
		if err := views.show(command); err != nil {
			notify("花火 Runner", "暂时无法打开桌面窗口，请从菜单栏重试。")
		}
	}
	showSettings := func() { showWindow(viewCommand{}) }

	menu := app.NewMenu()
	openAdmin := func() {
		config, err := readConfig(configPath)
		if err == nil && config.CloudURL != "" {
			cloud, err := validateCloud(config.CloudURL)
			if err == nil {
				showWindow(viewCommand{AdminURL: cloud + "/admin?" + url.Values{"desktopNode": {config.NodeID}}.Encode()})
				return
			}
		}
		showSettings()
	}
	menu.Add("打开测试后台").OnClick(func(*application.Context) { openAdmin() })
	menu.Add("本机设置与设备连接").OnClick(func(*application.Context) { showSettings() })
	if version := desktopBundleVersion(); configErr == nil && updateTeam(config) != "" && version != "" {
		updater := newDesktopUpdater(configPath, version, runtime.GOARCH)
		updater.automatic = selfUpdateEligible(executable)
		updater.install = func(ctx context.Context, offered *stagedDesktopRelease, progress func(string)) error {
			return updater.installRelease(ctx, runner, executable, offered, progress, app.Quit, func() error {
				views.stop()
				return relaunchInstalledDesktop(executable, configPath)
			})
		}
		action := "在 Installer 中打开 Runner "
		if updater.automatic {
			action = "安装 Runner "
		}
		check := menu.Add("检查 Runner 更新").OnClick(func(*application.Context) { updater.request() })
		install := menu.Add(action + "更新…").SetEnabled(false).
			OnClick(func(*application.Context) { updater.requestOpen() })
		app.Event.OnApplicationEvent(events.Mac.ApplicationDidFinishLaunching, func(*application.ApplicationEvent) {
			go updater.run(updateContext, func(label string, checking bool, version string) {
				application.InvokeSync(func() {
					check.SetLabel(label).SetEnabled(!checking)
					install.SetEnabled(version != "")
					if version == "" {
						install.SetLabel(action + "更新…")
					} else {
						install.SetLabel(action + version + "…")
					}
				})
			}, func(version string) {
				if updater.automatic {
					notify("花火 Runner 更新", "版本 "+version+" 已验证。可在菜单栏查看更新状态。")
				} else {
					notify("花火 Runner 有可用更新", "版本 "+version+" 已验证。可从菜单栏在 Installer 中打开安装包。")
				}
			})
		})
	}
	menu.AddSeparator()
	menu.Add("退出花火 Runner").OnClick(func(*application.Context) { app.Quit() })
	tray := app.SystemTray.New()
	tray.SetLabel("花火")
	tray.SetTooltip("花火 Runner")
	tray.SetMenu(menu)
	app.Event.OnApplicationEvent(events.Mac.ApplicationDidFinishLaunching, func(*application.ApplicationEvent) {
		go func() {
			if ack != nil {
				probeCtx, cancelProbe := context.WithTimeout(updateContext, 25*time.Second)
				probeErr := exec.CommandContext(probeCtx, runnerPath, "check", "--config", configPath).Run()
				cancelProbe()
				if probeErr != nil || !ack() {
					app.Quit()
					return
				}
				runner.mu.Lock()
				runner.updateReserved = false
				runner.mu.Unlock()
			} else if selfUpdateHandoffActive(executable) {
				app.Quit()
				return
			}
			if configErr != nil || config.Token == "" || runner.start() != nil {
				showSettings()
			}
		}()
	})
	return app.Run()
}

const settingsWindowName = "local-settings"

func newSettingsWindow(app *application.App) *application.WebviewWindow {
	return app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: settingsWindowName, Title: "花火 · 本机设置", URL: "wails://localhost/",
		Width: 760, Height: 760, MinWidth: 530, MinHeight: 460,
	})
}

func findADB(executable string) string {
	if path := bundledTool(executable, "adb"); path != "" {
		return path
	}
	if path, err := exec.LookPath("adb"); err == nil && filepath.IsAbs(path) {
		return path
	}
	if base, err := os.UserHomeDir(); err == nil {
		path := filepath.Join(base, "Library", "Android", "sdk", "platform-tools", "adb")
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			return path
		}
	}
	return ""
}
