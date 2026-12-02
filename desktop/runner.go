package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"huahuo.dev/harness/runner/platform/android"
)

type runnerProcess struct {
	*workerHandle
	stop     chan struct{}
	done     chan struct{}
	stopping bool
}

type runnerStatus struct {
	State   string `json:"state"`
	Running bool   `json:"running"`
	Failure string `json:"failure,omitempty"`
}

type supervisor struct {
	controlSocketPath func(string) (string, error)
	mu                sync.Mutex
	path              string
	configPath        string
	defaultADB        string
	current           *runnerProcess
	lastFailure       string
	updateReserved    bool
	onExit            func()
}

func (s *supervisor) status() runnerStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.current == nil {
		return runnerStatus{State: "stopped", Failure: s.lastFailure}
	}
	if s.current.stopping {
		return runnerStatus{State: "stopping", Running: s.current.workerHandle != nil}
	}
	if s.current.workerHandle == nil {
		return runnerStatus{State: "restarting"}
	}
	return runnerStatus{State: "running", Running: true}
}

func (s *supervisor) configure(input settingsInput) (runnerConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.updateReserved || s.current != nil {
		return runnerConfig{}, errors.New("请先停止本机执行器，再修改连接设置。")
	}
	prior, err := readConfig(s.configPath)
	if err != nil {
		return runnerConfig{}, err
	}
	return s.saveSettings(prior, input)
}

func (s *supervisor) saveSettings(prior runnerConfig, input settingsInput) (runnerConfig, error) {
	next, err := configure(prior, input, filepath.Dir(s.configPath))
	if err != nil {
		return runnerConfig{}, err
	}
	if next.ADBPath == "" {
		next.ADBPath = s.defaultADB
	}
	if err := saveConfig(s.configPath, next); err != nil {
		return runnerConfig{}, errors.New("无法保存本机执行器设置。")
	}
	return next, nil
}

func (s *supervisor) updateWDA(change func(*runnerConfig) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.updateReserved || s.current != nil {
		return errors.New("请先停止本机执行器，再修改 WDA 连接。")
	}
	config, err := readConfig(s.configPath)
	if err != nil {
		return err
	}
	if err := change(&config); err != nil {
		return err
	}
	if err := saveConfig(s.configPath, config); err != nil {
		return errors.New("无法保存 WDA 连接。")
	}
	return nil
}

func (s *supervisor) start() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.updateReserved {
		return errors.New("Runner 正在交接更新，请稍后再启动。")
	}
	if s.current != nil {
		if s.current.stopping {
			return errors.New("执行器正在停止，请稍后重试。")
		}
		return nil
	}
	worker, err := s.launchWorker()
	if err != nil {
		s.lastFailure = err.Error()
		return err
	}
	s.lastFailure = ""
	child := &runnerProcess{workerHandle: worker, done: make(chan struct{}), stop: make(chan struct{})}
	s.current = child
	go s.supervise(child, worker)
	return nil
}

func (s *supervisor) socketPath() (string, error) {
	if s.controlSocketPath != nil {
		return s.controlSocketPath(s.configPath)
	}
	return workerSocketPath(s.configPath)
}

func (s *supervisor) launchWorker() (*workerHandle, error) {
	config, err := readConfig(s.configPath)
	if err != nil {
		return nil, err
	}
	if config.Token == "" || config.CloudURL == "" || config.NodeID == "" {
		return nil, errors.New("请先保存云端地址、节点 ID 和执行器令牌。")
	}
	cmd := exec.Command(s.path, "run", "--config", s.configPath)
	path, err := s.socketPath()
	if err != nil {
		return nil, err
	}
	return openManagedWorker(path, cmd)
}

func (s *supervisor) supervise(child *runnerProcess, worker *workerHandle) {
	delays := [...]time.Duration{time.Second, 3 * time.Second, 10 * time.Second}
	var failure string
	defer func() {
		s.mu.Lock()
		if child.stopping {
			failure = ""
		}
		s.lastFailure = failure
		s.current = nil
		close(child.done)
		s.mu.Unlock()
		if failure != "" && s.onExit != nil {
			s.onExit()
		}
	}()
	for attempt := 0; ; {
		started := time.Now()
		worker.wait()
		s.mu.Lock()
		child.workerHandle = nil
		stopping := child.stopping
		s.mu.Unlock()
		if stopping {
			return
		}
		if time.Since(started) >= time.Minute {
			attempt = 0
		}
		if attempt == len(delays) {
			failure = "执行器连续退出，自动重启三次后已停止。请检查本机配置和是否已有执行器在运行，然后手动启动。"
			return
		}
		select {
		case <-child.stop:
			return
		case <-time.After(delays[attempt]):
		}
		attempt++
		s.mu.Lock()
		if child.stopping {
			s.mu.Unlock()
			return
		}
		var err error
		worker, err = s.launchWorker()
		child.workerHandle = worker
		s.mu.Unlock()
		if err != nil {
			failure = err.Error()
			return
		}
	}
}

func (s *supervisor) stop() error {
	s.mu.Lock()
	child := s.current
	if child == nil {
		s.mu.Unlock()
		return nil
	}
	worker := child.workerHandle
	if !child.stopping {
		child.stopping = true
		close(child.stop)
	}
	s.mu.Unlock()
	if worker != nil {
		if err := worker.stop(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			select {
			case <-child.done:
				return nil
			default:
				return errors.New("未能通知执行器停止。请查看当前状态后重试。")
			}
		}
	}
	select {
	case <-child.done:
		return nil
	case <-time.After(15 * time.Second):
		if worker != nil && worker.cmd != nil {
			_ = worker.cmd.Process.Kill()
			<-child.done
			return nil
		}
		return errors.New("执行器尚未确认退出。请稍后重试停止。")
	}
}

type deviceInventory struct {
	Devices  []deviceRow `json:"devices"`
	Warnings []string    `json:"warnings,omitempty"`
}

func (s *supervisor) devices(ctx context.Context) (deviceInventory, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	path := s.configPath
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		dir, err := os.MkdirTemp("", "huahuo-runner-discovery-")
		if err != nil {
			return deviceInventory{}, errors.New("无法准备本机设备扫描。")
		}
		defer os.RemoveAll(dir)
		path = filepath.Join(dir, "config.json")
		if err := saveConfig(path, runnerConfig{ADBPath: s.defaultADB}); err != nil {
			return deviceInventory{}, errors.New("无法准备本机设备扫描。")
		}
	}
	output, err := exec.CommandContext(ctx, s.path, "devices", "--config", path).Output()
	if err != nil {
		return deviceInventory{}, errors.New("读取设备失败。请检查 ADB、Xcode 和本机权限。")
	}
	var result deviceInventory
	if err := json.Unmarshal(output, &result); err != nil {
		// Earlier companions returned a bare device array.
		if err := json.Unmarshal(output, &result.Devices); err != nil {
			return deviceInventory{}, errors.New("执行器返回的设备信息格式无效。")
		}
	}
	if result.Devices == nil {
		result.Devices = []deviceRow{}
	}
	result.Warnings = discoveryWarnings(result.Warnings)
	return result, nil
}

func discoveryWarnings(raw []string) []string {
	var warnings []string
	for _, joined := range raw {
		for line := range strings.SplitSeq(joined, "\n") {
			var message string
			switch {
			case strings.HasPrefix(line, "discover android:"):
				message = "安卓设备扫描未完成。请检查本机 ADB，确认手机已通过 USB 或无线调试连接，再刷新设备。"
			case strings.HasPrefix(line, "discover ios:"):
				message = "iPhone 设备扫描未完成。请接好 iPhone 数据线，或确认已配对的 iPhone 和 Mac 连上同一 Wi-Fi，再刷新设备。"
			case strings.TrimSpace(line) != "":
				message = "部分设备扫描未完成，请检查本机设备连接后重试。"
			}
			if message != "" && !slices.Contains(warnings, message) {
				warnings = append(warnings, message)
			}
		}
	}
	return warnings
}

type deviceRow struct {
	ID           string `json:"id"`
	Name         string `json:"name,omitempty"`
	Model        string `json:"model,omitempty"`
	Platform     string `json:"platform"`
	Connection   string `json:"connection"`
	ConnectionID string `json:"connectionId,omitempty"`
	Readiness    string `json:"readiness,omitempty"`
}

type adbRunner struct {
	path string
}

// adb can successfully pair even when mDNS discovery is unavailable.
func (a adbRunner) pair(ctx context.Context, address, code string) (bool, error) {
	target, err := localDeviceAddress(address)
	if err != nil {
		return false, err
	}
	if !pairCodePattern.MatchString(code) {
		return false, errors.New("请输入手机上显示的六位配对码。")
	}
	answer, err := a.run(ctx, []string{"pair", target}, code+"\n")
	if err != nil {
		return false, err
	}
	answer = strings.TrimSpace(strings.TrimPrefix(answer, "Enter pairing code:"))
	paired := "Successfully paired to " + target
	if answer == paired {
		return false, nil
	}
	guid, ok := strings.CutPrefix(answer, paired+" [guid=")
	if !ok || !strings.HasSuffix(guid, "]") {
		return false, errors.New("手机未确认配对成功。请检查配对地址和配对码。")
	}
	return android.New(android.Options{ADBPath: a.path}).ConnectPaired(ctx, target, strings.TrimSuffix(guid, "]")), nil
}

func (a adbRunner) connect(ctx context.Context, address string) error {
	target, err := localDeviceAddress(address)
	if err != nil {
		return err
	}
	answer, err := a.run(ctx, []string{"connect", target}, "")
	if err != nil {
		return err
	}
	if answer == "connected to "+target || answer == "already connected to "+target {
		return nil
	}
	return errors.New("请核对无线调试主页面的调试地址后再试。")
}

func (a adbRunner) run(ctx context.Context, args []string, input string) (string, error) {
	if a.path == "" {
		return "", errors.New("找不到 Android platform-tools。请检查安装包或本机 SDK。")
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, a.path, args...)
	command.Stdin = strings.NewReader(input)
	output, err := command.Output()
	if err != nil || len(output) > 4096 {
		return "", errors.New("安卓手机连接未完成。请检查手机上当前显示的地址、端口和配对状态。")
	}
	return strings.TrimSpace(string(output)), nil
}

func bundledTool(executable, name string) string {
	for _, path := range []string{
		filepath.Join(filepath.Dir(executable), name),
		filepath.Join(filepath.Dir(executable), "..", "Resources", "bin", name),
	} {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			return filepath.Clean(path)
		}
	}
	return ""
}
