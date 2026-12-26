package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

var appPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{1,199}$`)

type config struct {
	DeviceIDs                []string                    `json:"deviceIds,omitempty"`
	CloudURL                 string                      `json:"cloudUrl"`
	NodeID                   string                      `json:"nodeId"`
	Token                    string                      `json:"token"`
	StateDir                 string                      `json:"stateDir"`
	AAPT2Path                string                      `json:"aapt2Path"`
	AndroidOSSAllowedOrigins []string                    `json:"androidOssAllowedOrigins,omitempty"`
	AndroidWirelessHardware  []string                    `json:"androidWirelessHardware,omitempty"`
	AndroidWirelessPairs     []android.WirelessPair      `json:"androidWirelessPairs,omitempty"`
	AndroidOSSCacheMiB       int64                       `json:"androidOssCacheMiB,omitempty"`
	IOSManagedWDA            map[string]managedWDAConfig `json:"iosManagedWDA,omitempty"`
	ADBPath                  string                      `json:"adbPath"`
	AndroidAppID             string                      `json:"androidAppId"`
	IOSAppID                 string                      `json:"iosAppId"`
	IOSWDA                   map[string]string           `json:"iosWDA"`
	EmulatorID               string                      `json:"androidEmulatorId"`
	VisionRecovery           *bool                       `json:"visionRecovery"`
	Screenshots              bool                        `json:"allowScreenshots"`
}

func readConfig(path string) (config, error) {
	var cfg config
	if path != "" {
		info, err := os.Stat(path)
		if err != nil {
			return cfg, err
		}
		if !info.Mode().IsRegular() || info.Size() > 65_536 || info.Mode().Perm()&0o077 != 0 {
			return cfg, errors.New("Runner config must be a private JSON file")
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return cfg, err
		}
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return cfg, errors.New("Runner config is not valid JSON")
		}
	} else {
		cfg = config{
			CloudURL:     os.Getenv("HARNESS_CLOUD_URL"),
			NodeID:       os.Getenv("HARNESS_NODE_ID"),
			Token:        os.Getenv("HARNESS_RUNNER_TOKEN"),
			StateDir:     os.Getenv("HARNESS_RUNNER_STATE"),
			AAPT2Path:    os.Getenv("HARNESS_AAPT2_PATH"),
			ADBPath:      os.Getenv("HARNESS_ADB_PATH"),
			AndroidAppID: os.Getenv("HARNESS_ANDROID_APP_ID"),
			IOSAppID:     os.Getenv("HARNESS_IOS_APP_ID"),
			EmulatorID:   os.Getenv("HARNESS_ANDROID_EMULATOR_ID"),
			Screenshots:  os.Getenv("HARNESS_ALLOW_SCREENSHOTS") == "1",
		}
		if value := os.Getenv("HARNESS_VISION_RECOVERY"); value != "" {
			enabled := value == "1"
			cfg.VisionRecovery = &enabled
		}
	}
	if path == "" {
		if filters := os.Getenv("HARNESS_DEVICE_IDS"); filters != "" {
			cfg.DeviceIDs = strings.Split(filters, ",")
		}
	}
	// The source onboarding command can add one explicitly paired phone to
	// this launch. Preserve every other device and its existing WDA settings.
	if udid, bundle := os.Getenv("HARNESS_WDA_UDID"), os.Getenv("HARNESS_WDA_BUNDLE_ID"); udid != "" && bundle != "" {
		if !ios.ValidPhysicalUDID(udid) {
			return cfg, errors.New("invalid managed iPhone UDID")
		}
		if cfg.IOSManagedWDA == nil {
			cfg.IOSManagedWDA = make(map[string]managedWDAConfig)
		}
		entry := cfg.IOSManagedWDA[udid]
		bundle = strings.TrimSuffix(bundle, ".xctrunner") + ".xctrunner"
		if bundle != entry.BundleID {
			entry.SignedAppPath = ""
		}
		entry.BundleID = bundle
		if path := os.Getenv("HARNESS_WDA_SIGNED_APP"); path != "" {
			entry.SignedAppPath = path
		}
		cfg.IOSManagedWDA[udid] = entry
	}
	for id, entry := range cfg.IOSManagedWDA {
		if entry.SignedAppPath != "" {
			entry.build = signedWDABuild(entry.SignedAppPath)
			cfg.IOSManagedWDA[id] = entry
		}
	}
	if cfg.CloudURL == "" {
		cfg.CloudURL = "http://127.0.0.1:4111"
	}
	if cfg.NodeID == "" {
		cfg.NodeID = "huahuo-mac"
	}
	if cfg.AndroidAppID == "" {
		cfg.AndroidAppID = protocol.DefaultAndroidAppID
	}
	if cfg.IOSAppID == "" {
		cfg.IOSAppID = protocol.DefaultIOSAppID
	}
	if !appPattern.MatchString(cfg.AndroidAppID) || !appPattern.MatchString(cfg.IOSAppID) {
		return cfg, errors.New("invalid approved app ID")
	}
	return cfg, nil
}

func (cfg config) visionRecoveryEnabled() bool {
	if cfg.VisionRecovery != nil {
		return *cfg.VisionRecovery
	}
	return strings.TrimRight(cfg.CloudURL, "/") == teamCloud
}

// Apply packaged tools as defaults so an existing private config can move with the app.
func usePackagedTools(cfg *config, executable, platform string) string {
	if platform == "linux" && cfg.AAPT2Path == "" {
		cfg.AAPT2Path = existingTool("/usr/bin/aapt2")
	}
	if platform != "darwin" || !filepath.IsAbs(executable) {
		return ""
	}
	bin := filepath.Dir(executable)
	contents := filepath.Dir(filepath.Dir(bin))
	if filepath.Base(bin) == "MacOS" && filepath.Base(filepath.Dir(bin)) == "Contents" && filepath.Ext(filepath.Dir(filepath.Dir(bin))) == ".app" {
		contents = filepath.Dir(bin)
		bin = filepath.Join(contents, "Resources", "bin")
	}
	if filepath.Base(contents) != "Contents" || filepath.Ext(filepath.Dir(contents)) != ".app" ||
		bin != filepath.Join(contents, "Resources", "bin") {
		return ""
	}
	if cfg.AAPT2Path == "" {
		cfg.AAPT2Path = existingTool(filepath.Join(bin, "aapt2"))
	}
	if cfg.ADBPath == "" {
		cfg.ADBPath = existingTool(filepath.Join(bin, "adb"))
	}
	return filepath.Join(contents, "Resources", "uiautomator2")
}

func existingTool(path string) string {
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
		return path
	}
	return ""
}

func nodeDisplayName() string {
	if runtime.GOOS == "darwin" {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		value, err := exec.CommandContext(ctx, "/usr/sbin/scutil", "--get", "ComputerName").Output()
		name := strings.TrimSpace(string(value))
		if err == nil && name != "" && len([]rune(name)) <= 128 {
			return name
		}
	}
	host, _ := os.Hostname()
	return host
}

func keepMacAwake() func() {
	if runtime.GOOS != "darwin" {
		return func() {}
	}
	if release := nativeIdleSleepAssertion(); release != nil {
		return release
	}
	ctx, release := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, "/usr/bin/caffeinate", "-i", "-w", fmt.Sprint(os.Getpid()))
	if err := cmd.Start(); err != nil {
		log.Print("macOS idle sleep prevention could not be started")
		release()
		return func() {}
	}
	go func() {
		_ = cmd.Wait()
		release()
	}()
	return release
}

func execute(args []string) error { return executeMonitored(args, nil, nil) }
func executeMonitored(args []string, menu *runner.MenuMonitor, watch func(context.Context, context.CancelFunc, *runner.UpdateDrain)) error {
	flags := flag.NewFlagSet("runner-go", flag.ContinueOnError)
	path := flags.String("config", "", "Private Runner configuration file")
	if len(args) == 0 || (args[0] != "run" && args[0] != "devices" && args[0] != "check") {
		return errors.New("usage: runner-go {run|devices} [--config PATH] or runner-go check --config PATH")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected Runner arguments")
	}
	if args[0] == "check" && *path == "" {
		return errors.New("check requires --config PATH")
	}
	var control *net.UnixListener
	if args[0] == "run" {
		var err error
		control, err = inheritedDesktopControl()
		if err != nil {
			return err
		}
		if control != nil {
			defer control.Close()
		}
	}
	cfg, err := readConfig(*path)
	if err != nil {
		return err
	}
	if err := (ios.Driver{Endpoints: cfg.IOSWDA}).CheckEndpointBindings(); err != nil {
		if args[0] == "check" {
			return err
		}
		log.Print(err)
	}
	executable, _ := os.Executable()
	helperAPKDir := usePackagedTools(&cfg, executable, runtime.GOOS)
	host := nodeDisplayName()
	adbOptions := android.Options{HelperAPKDir: helperAPKDir, ADBPath: cfg.ADBPath, NodeID: cfg.NodeID, EmulatorID: cfg.EmulatorID}
	adbOptions.SetHelperIdentity(cfg.Token)
	adbOptions.WaitForReconnectPolicy = args[0] == "run"
	if args[0] != "devices" {
		if cfg.StateDir == "" {
			base, err := os.UserConfigDir()
			if err != nil {
				return err
			}
			cfg.StateDir = filepath.Join(base, "Huahuo Harness", "Runner")
			if runtime.GOOS == "darwin" {
				cfg.StateDir = filepath.Join(base, "com.hangzhouchuda.huahuo-runner", "runner-state")
			}
		}
		adbOptions.ReconnectStatePath = filepath.Join(cfg.StateDir, "android-wireless-known.json")
		adbOptions.TrustedWirelessHardware = cfg.AndroidWirelessHardware
		adbOptions.WirelessPairs = cfg.AndroidWirelessPairs
	}
	rawAndroid := android.New(adbOptions)
	drivers := map[string]runner.Driver{protocol.Android: androidDriver{rawAndroid}}
	hasCoreDevice := runtime.GOOS == "darwin" && ios.CoreDeviceAvailable(context.Background())
	if runtime.GOOS == "darwin" {
		driver := iosDriver{active: &sync.Map{}, raw: ios.Driver{Endpoints: cfg.IOSWDA}, managed: cfg.IOSManagedWDA}
		if cfg.StateDir != "" {
			driver.raw.RouteHistory = &ios.WDARouteHistory{}
			driver.raw.DiagnosticDir = filepath.Join(cfg.StateDir, "wda-diagnostics")
		}
		if hasCoreDevice || ios.LegacyToolAvailable() {
			driver.coreDisplay = &ios.CoreDeviceInventory{WaitForReconnectPolicy: args[0] == "run"}
		} else {
			driver.wifi = &ios.PairedWiFiInventory{}
		}
		drivers[protocol.IOS] = driver
	}
	allowed := map[string]bool{}
	for _, id := range cfg.DeviceIDs {
		id = strings.TrimSpace(id)
		if matched, _ := regexp.MatchString("^[a-f0-9]{64}$", id); !matched {
			return errors.New("invalid allowed device hardware hash")
		}
		allowed[id] = true
	}
	service := runner.Service{SupportsGoals: os.Getenv("HARNESS_GOAL_RUNNER") == "1" && len(allowed) == 1, AllowedHardware: allowed, Drivers: drivers, NodeName: host, Screenshots: cfg.Screenshots, Vision: cfg.visionRecoveryEnabled(), AppIDs: map[string]string{
		protocol.Android: cfg.AndroidAppID, protocol.IOS: cfg.IOSAppID,
	}, Builds: make(map[string]runner.VersionBuildPreparer)}
	if service.SupportsGoals && cfg.AndroidAppID != "" {
		drivers[protocol.Android] = goalDriver{androidDriver{rawAndroid}}
	}
	if (hasCoreDevice || ios.LegacyToolAvailable()) && cfg.IOSAppID != "" {
		service.Builds[protocol.IOS] = iosTestFlightBuild{}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if args[0] == "devices" {
		devices, err := service.Discover(ctx)
		var warnings []string
		if err != nil {
			warnings = append(warnings, err.Error())
		}
		return json.NewEncoder(os.Stdout).Encode(struct {
			Devices  []protocol.Device `json:"devices"`
			Warnings []string          `json:"warnings,omitempty"`
		}{devices, warnings})
	}
	client, err := cloud.New(cfg.CloudURL, cfg.NodeID, cfg.Token)
	if err != nil {
		return err
	}
	if menu != nil {
		info := filepath.Join(filepath.Dir(filepath.Dir(executable)), "Info.plist")
		if version, err := exec.Command("/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", info).Output(); err == nil {
			client.MacVersion = strings.TrimSpace(string(version))
		}
	}
	service.Cloud = client
	cache := filepath.Join(cfg.StateDir, "apk-cache")
	if cfg.AAPT2Path != "" {
		info, err := os.Stat(cfg.AAPT2Path)
		if err != nil || !filepath.IsAbs(cfg.AAPT2Path) || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
			return errors.New("aapt2Path must point to an executable AAPT2 binary")
		}
		service.UploadedAPK = androidUploadedAPK{driver: rawAndroid, aapt2: cfg.AAPT2Path, cache: cache}
	}
	versionBuild, err := newAndroidVersionBuild(rawAndroid, cfg.AAPT2Path, cache, androidOSSOptions{
		AllowedOrigins: cfg.AndroidOSSAllowedOrigins, CacheMiB: cfg.AndroidOSSCacheMiB,
	})
	if err != nil {
		return err
	}
	if versionBuild != nil {
		service.Builds[protocol.Android] = versionBuild
	}
	service.Store, err = runner.NewJournalStore(cfg.StateDir)
	if err != nil {
		return err
	}
	lockFile, err := os.OpenFile(filepath.Join(cfg.StateDir, ".runner-go.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	// A watcher observing EOF may immediately launch a replacement. Release
	// the state lock before exposing completion over the control socket.
	var closeControl func()
	defer func() {
		if closeControl != nil {
			closeControl()
		}
	}()
	defer lockFile.Close()
	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New("a Go Runner already uses this state directory")
	}
	if args[0] == "check" {
		// Glob in JournalStore.Load skips unreadable directories.
		if _, err := os.ReadDir(cfg.StateDir); err != nil {
			return err
		}
		_, err := service.Store.Load()
		return err
	}
	service.Store.Menu = menu
	if control != nil || watch != nil {
		var stopRunner context.CancelFunc
		ctx, stopRunner = context.WithCancel(ctx)
		defer stopRunner()
		service.UpdateDrain = runner.NewUpdateDrain()
		if control != nil {
			closeControl, err = serveDesktopControl(control, stopRunner, service.UpdateDrain)
			if err != nil {
				return err
			}
		}
		if watch != nil {
			watch(ctx, stopRunner, service.UpdateDrain)
		}
	}
	releaseAwake := keepMacAwake()
	defer releaseAwake()
	log.Printf("Go Runner %s is connecting to Harness Cloud", cfg.NodeID)
	err = service.Run(ctx)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "goal-media" {
		if err := goalMediaCommand(os.Args[2:]); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "connect" {
		if err := connectCommand(os.Args[2:], func(message string) { fmt.Println(message) }); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "apk" {
		var path string
		switch {
		case len(os.Args) == 4 && os.Args[2] == "publish" && os.Args[3] != "":
			path = os.Args[3]
		case len(os.Args) == 3 && os.Args[2] == "list":
		default:
			log.Fatal("用法：HuahuoRunner apk publish <文件.apk> 或 HuahuoRunner apk list")
		}
		if err := apkCommand(context.Background(), path, os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "bind" {
		if err := bindNode(os.Args[2:], os.Stdin); err != nil {
			log.Print(err)
			os.Exit(1)
		}
		fmt.Println("节点已验证并保存。")
		return
	}
	if handled, err := menuCommand(os.Args[1:]); handled {
		if err != nil {
			log.Print(err)
			os.Exit(1)
		}
		return
	}
	if err := execute(os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}
