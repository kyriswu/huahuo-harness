package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestLocalSettingsAccessAndCredentialStorage(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "settings", "config.json")
	h, err := newLocalUI(&supervisor{configPath: configPath, defaultADB: "/test/adb"})
	if err != nil {
		t.Fatal(err)
	}
	secret := strings.Repeat("synthetic-test-token-", 2)
	payload := `{"cloudUrl":"https://qa.example.test/admin","nodeId":"test-mac","token":"` + secret + `"}`
	request := func(method, address, key, origin, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, address, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Harness-Local", key)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	want := func(w *httptest.ResponseRecorder, code int) {
		t.Helper()
		if w.Code != code {
			t.Fatalf("status %v, wanted %v: %s", w.Code, code, w.Body)
		}
	}
	want(request("POST", "wails://localhost/local/settings", "", "", payload), 403)
	want(request("POST", "wails://localhost/local/settings", h.key, "https://qa.example.test", payload), 403)
	want(request("POST", "https://localhost/local/settings", h.key, "", payload), 404)
	want(request("POST", "wails://localhost/local/settings", h.key, "", payload+`{}`), 400)
	want(request("GET", "wails://localhost/local/login-status", "", "", ""), 403)
	login := request("GET", "wails://localhost/local/login-status", h.key, "", "")
	want(login, http.StatusOK)
	var loginState map[string]string
	if err := json.Unmarshal(login.Body.Bytes(), &loginState); err != nil || len(loginState) != 1 || loginState["login"] == "" {
		t.Fatal("refreshing login status must return just the current login state")
	}
	want(request("GET", "wails://localhost/local/login-settings", h.key, "", ""), 404)
	want(request("POST", "wails://localhost/local/login-settings", "", "", `{}`), 403)
	want(request("POST", "wails://localhost/local/login-settings", h.key, "https://qa.example.test", `{}`), 403)
	want(request("POST", "wails://localhost/local/login-settings", h.key, "", `{"unknown":true}`), 400)
	if _, err := os.Stat(configPath); !os.IsNotExist(err) {
		t.Fatalf("denied setting created a config: %v", err)
	}
	page := request("GET", "wails://localhost/", "", "", "")
	want(page, 200)
	if !strings.Contains(page.Body.String(), h.key) || page.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("local HTML has no protected embedded bridge key")
	}

	w := request("POST", "wails://localhost/local/settings", h.key, "null", payload)
	want(w, 200)
	if strings.Contains(w.Body.String(), secret) {
		t.Fatal("saving settings disclosed the Runner token")
	}
	config, err := readConfig(configPath)
	if err != nil || config.Token != secret || config.CloudURL != "https://qa.example.test" || config.ADBPath != "/test/adb" {
		t.Fatal("private configuration did not round-trip")
	}
	info, err := os.Stat(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("config mode is %v", info.Mode().Perm())
	}
	// Wails leaves the implicit request host and clears URL scheme to match net/http server semantics.
	r := httptest.NewRequest(http.MethodGet, "/local/status", nil)
	r.Host = "localhost"
	r.Header.Set("X-Harness-Local", h.key)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	want(w, 200)
	if strings.Contains(w.Body.String(), secret) || !strings.Contains(w.Body.String(), `"hasToken":true`) {
		t.Fatal("status did not redact the Runner token")
	}

	config.AAPT2Path = "/test/aapt2"
	visionRecovery := false
	config.VisionRecovery = &visionRecovery
	config.DesktopUpdateTeamID = "ABC123DE45"
	config.AndroidOSSAllowedOrigins = []string{"https://builds.example.test", "https://builds2.example.test"}
	config.AndroidOSSCacheMiB = 444
	config.AndroidWirelessHardware = []string{strings.Repeat("5", 64)}
	config.AndroidWirelessPairs = []wirelessPairConfig{{HardwareHash: config.AndroidWirelessHardware[0], Endpoint: "192.168.0.5:37123"}}
	if err := saveConfig(configPath, config); err != nil {
		t.Fatal(err)
	}
	want(request("POST", "wails://localhost/local/settings", h.key, "", `{"cloudUrl":"https://qa.example.test","nodeId":"updated"}`), 200)
	prior, err := readConfig(configPath)
	if err != nil || prior.Token != secret || prior.NodeID != "updated" || prior.AAPT2Path != "/test/aapt2" || prior.VisionRecovery == nil || *prior.VisionRecovery || prior.DesktopUpdateTeamID != "ABC123DE45" ||
		prior.AndroidOSSCacheMiB != 444 || !slices.Equal(prior.AndroidOSSAllowedOrigins, config.AndroidOSSAllowedOrigins) ||
		!slices.Equal(prior.AndroidWirelessHardware, config.AndroidWirelessHardware) || !slices.Equal(prior.AndroidWirelessPairs, config.AndroidWirelessPairs) {
		t.Fatal("updating settings dropped existing private configuration")
	}
}

func TestRunnerTokenCharactersAndLength(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value string
		valid bool
	}{
		{"short", strings.Repeat("a", 31), false},
		{"minimum", strings.Repeat("a", 32), true},
		{"unicode minimum", strings.Repeat("花", 32), true},
		{"short multibyte", strings.Repeat("花", 31), false},
		{"unicode maximum", strings.Repeat("火", 512), true},
		{"too long", strings.Repeat("a", 513), false},
		{"space", strings.Repeat("a", 31) + " ", false},
		{"nonbreaking space", strings.Repeat("a", 31) + "\u00a0", false},
		{"format character", strings.Repeat("a", 31) + "\u200b", false},
		{"control character", strings.Repeat("a", 31) + "\x01", false},
		{"line break", strings.Repeat("a", 32) + "\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if validRunnerToken(tc.value) != tc.valid {
				t.Error("unexpected token validation result")
			}
		})
	}
}

func TestApprovedOnboardingArguments(t *testing.T) {
	for _, value := range []string{"1.2.3.4:5555", "qa.test:5555", "127.0.0.1:5555", "192.168.0.2:65536", "192.168.0.2:0", "192.168.0.2:5555;ls", "[::ffff:192.168.0.2]:5555"} {
		if _, err := localDeviceAddress(value); err == nil {
			t.Fatalf("accepted device address %q", value)
		}
	}
	for _, value := range []string{"http://qa.test", "file:///local", "https://qa.test/admin#unsafe", "https://user@qa.test", "https://qa.test/redirect", "https://qa.test:0"} {
		if _, err := validateCloud(value); err == nil {
			t.Fatalf("accepted cloud address %q", value)
		}
	}
	dir := t.TempDir()
	adb := filepath.Join(dir, "fake-adb")
	trace := filepath.Join(dir, "adb-trace")
	t.Setenv("HARNESS_DESKTOP_ADB_TRACE", trace)
	script := `#!/bin/sh
printf '%s\n' "$@" > "$HARNESS_DESKTOP_ADB_TRACE"
case "$1" in
  pair) IFS= read -r code; [ "$code" = 123456 ] || exit 2; printf 'Successfully paired to %s\n' "$2";;
  connect) printf 'connected to %s\n' "$2";;
  *) exit 2;;
esac
`
	if err := os.WriteFile(adb, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	native := adbRunner{path: adb}
	if connected, err := native.pair(t.Context(), "192.168.0.2:41931", "123456"); err != nil || connected {
		t.Fatal(err)
	}
	log, err := os.ReadFile(trace)
	if err != nil || !bytes.Equal(log, []byte("pair\n192.168.0.2:41931\n")) {
		t.Fatalf("unexpected pair arguments: %q, %v", log, err)
	}
	if err := native.connect(t.Context(), "[fd13::1]:55123"); err != nil {
		t.Fatal(err)
	}
	log, err = os.ReadFile(trace)
	if err != nil || !bytes.Equal(log, []byte("connect\n[fd13::1]:55123\n")) {
		t.Fatalf("unexpected connect arguments: %q, %v", log, err)
	}
}

func TestDiscoverDevicesWithConfiguredCompanion(t *testing.T) {
	dir := t.TempDir()
	s := supervisor{path: filepath.Join(dir, "fake-runner"), configPath: filepath.Join(dir, "config.json")}
	t.Setenv("HARNESS_DESKTOP_TEST_CONFIG", s.configPath)
	if err := saveConfig(s.configPath, runnerConfig{}); err != nil {
		t.Fatal(err)
	}
	script := `#!/bin/sh
[ "$1" = devices ] && [ "$2" = --config ] &&
  [ "$3" = "$HARNESS_DESKTOP_TEST_CONFIG" ] && [ "$#" -eq 3 ] || exit 2
printf '%s\n' '{"devices":[{"id":"test-device","name":"Test Phone","platform":"android","connection":"adb"}]}'
`
	if err := os.WriteFile(s.path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	list, err := s.devices(t.Context())
	if err != nil || len(list.Devices) != 1 || list.Devices[0].Name != "Test Phone" {
		t.Fatalf("discovery failed: %v, %v", list, err)
	}

}

func TestAndroidDownloadOriginsSaveAndClear(t *testing.T) {
	const cloudURL = "https://qa.example.test"
	prior := runnerConfig{CloudURL: cloudURL, Token: strings.Repeat("x", 32), AndroidOSSAllowedOrigins: []string{"https://old.example.test"}}
	input := settingsInput{CloudURL: cloudURL, NodeID: "test",
		AndroidOSSAllowedOrigins: []string{" HTTPS://BUILDS.example.test/ ", "https://builds.example.test", "https://cdn.example.test:8443"}}
	updated, err := configure(prior, input, t.TempDir())
	want := []string{"https://builds.example.test", "https://cdn.example.test:8443"}
	if err != nil || !slices.Equal(updated.AndroidOSSAllowedOrigins, want) || !slices.Equal(updated.public().AndroidOSSAllowedOrigins, want) {
		t.Fatalf("unexpected saved origins: %v %v", updated.AndroidOSSAllowedOrigins, err)
	}
	for _, invalid := range []string{"http://builds.example.test", "https://builds.example.test/private.apk",
		"https://builds.example.test/?sig=hidden", "https://user:secret@builds.example.test",
		"https://*.example.test", "https://builds.example.test:65536", "https://builds.example.test/#"} {
		input.AndroidOSSAllowedOrigins = []string{invalid}
		if _, err := configure(prior, input, t.TempDir()); err == nil {
			t.Fatalf("accepted invalid source %q", invalid)
		}
		private := runnerConfig{AndroidOSSAllowedOrigins: []string{invalid}}
		if len(private.public().AndroidOSSAllowedOrigins) != 0 {
			t.Fatal("exposed invalid source in local settings")
		}
	}
	input.AndroidOSSAllowedOrigins = []string{}
	cleared, err := configure(updated, input, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "config.json")
	if err := saveConfig(file, cleared); err != nil {
		t.Fatal(err)
	}
	saved, err := readConfig(file)
	if err != nil || saved.AndroidOSSAllowedOrigins == nil || len(saved.AndroidOSSAllowedOrigins) != 0 {
		t.Fatal("explicit empty list was lost when saving")
	}
}

func TestLocalDevicesReturnsPartialResultsAndSafeWarnings(t *testing.T) {
	dir := t.TempDir()
	s := supervisor{path: filepath.Join(dir, "fake-runner"), configPath: filepath.Join(dir, "unconfigured.json")}
	if err := os.WriteFile(s.path, []byte("#!/bin/sh\nprintf '%s\\n' \"$DEVICE_FIXTURE\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	h, err := newLocalUI(&s)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		fixture  string
		devices  int
		warnings []string
	}{
		{"legacy", `[{"name":"Test Phone","platform":"ios"}]`, 1, nil},
		{"empty", `{"devices":null}`, 0, nil},
		{"partial", `{"devices":[{"platform":"android"}],"warnings":["discover ios: private-diagnostic"]}`, 1, []string{"iPhone"}},
		{"both", `{"devices":[],"warnings":["discover android: private-diagnostic\ndiscover ios: private-diagnostic","discover ios: private-diagnostic"]}`, 0, []string{"安卓", "iPhone"}},
		{"unclassified", `{"devices":[],"warnings":["private-diagnostic"]}`, 0, []string{"部分"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("DEVICE_FIXTURE", tc.fixture)
			r := httptest.NewRequest(http.MethodGet, "wails://localhost/local/devices", nil)
			r.Header.Set("X-Harness-Local", h.key)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			var inventory deviceInventory
			if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &inventory) != nil ||
				inventory.Devices == nil || len(inventory.Devices) != tc.devices || len(inventory.Warnings) != len(tc.warnings) ||
				strings.Contains(w.Body.String(), "private-diagnostic") {
				t.Fatalf("unexpected device inventory %d %s", w.Code, w.Body)
			}
			for i, prefix := range tc.warnings {
				if !strings.HasPrefix(inventory.Warnings[i], prefix) {
					t.Fatalf("expected %q advice, got %q", prefix, inventory.Warnings[i])
				}
			}
		})
	}
}

func TestWDAEndpointCanOnlyTargetLocalOrigin(t *testing.T) {
	var config runnerConfig
	const udid = "00008030-000021BA11FA802E"
	for _, endpoint := range []string{"http://localhost:8100", "http://203.0.113.2:8100", "http://user@127.0.0.1:8100", "http://127.0.0.1:8100/shell", "http://127.0.0.1:99999"} {
		if err := changeWDA(&config, udid, endpoint); err == nil {
			t.Fatalf("accepted WDA endpoint %q", endpoint)
		}
	}
	if err := changeWDA(&config, udid, "http://[fd04::e]:8100/"); err != nil {
		t.Fatal(err)
	}
	if config.IOSWDA[strings.ToLower(udid)] != "http://[fd04::e]:8100" {
		t.Fatal("safe WDA endpoint did not round-trip")
	}
	if err := changeWDA(&config, udid, ""); err != nil || len(config.IOSWDA) != 0 {
		t.Fatalf("removing WDA endpoint failed: %v", err)
	}
}

func TestLocalManagedWDAAndManualRouteCanBeSavedAndRemovedSeparately(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "config.json")
	h, err := newLocalUI(&supervisor{configPath: configPath})
	if err != nil {
		t.Fatal(err)
	}
	post := func(path, body string, expected int) {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "wails://localhost/local/"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Harness-Local", h.key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != expected {
			t.Fatalf("%s status %d, wanted %d: %s", path, w.Code, expected, w.Body)
		}
	}
	config := func() runnerConfig {
		t.Helper()
		result, err := readConfig(configPath)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	const udid = "00008030-000021BA11FA802E"
	key := strings.ToLower(udid)
	prefix := `{"udid":"` + udid + `"`
	for _, value := range []string{
		`,"bundleId":"com.example.WebDriverAgentRunner"}`,
		`,"bundleId":"com.example.WebDriverAgentRunner.xctrunner","uiTargetBundleId":"invalid_target"}`,
		`,"bundleId":"com.example.WebDriverAgentRunner.xctrunner","startupTimeoutMs":120001}`,
	} {
		post("wda-managed", prefix+value, 400)
	}
	post("wda-managed", `{"udid":"not-a-udid","bundleId":"com.example.WebDriverAgentRunner.xctrunner"}`, 400)
	post("wda-managed", prefix+`,"bundleId":"com.example.WebDriverAgentRunner.xctrunner","uiTargetBundleId":"com.example.Target","startupTimeoutMs":60000}`, 200)
	saved := config()
	managed, exists := saved.IOSManagedWDA[key]
	if !exists || managed.BundleID != "com.example.WebDriverAgentRunner.xctrunner" ||
		managed.UITargetBundleID != "com.example.Target" || managed.StartupTimeoutMS != 60_000 || len(saved.IOSWDA) != 0 {
		t.Fatalf("managed WDA should save independently of a manual address: %#v", saved)
	}

	post("wda", prefix+`,"endpoint":"http://127.0.0.1:8100"}`, 200)
	post("wda", prefix+`}`, 400)
	post("wda-managed", prefix+`}`, 400)
	saved = config()
	if saved.IOSWDA[key] != "http://127.0.0.1:8100" || saved.IOSManagedWDA[key] != managed {
		t.Fatalf("an incomplete save should not clear either entry: %#v", saved)
	}

	post("wda", prefix+`,"remove":true}`, 200)
	saved = config()
	if len(saved.IOSWDA) != 0 || saved.IOSManagedWDA[key] != managed {
		t.Fatalf("removing a manual route changed managed WDA: %#v", saved)
	}
	post("wda", prefix+`,"endpoint":"http://127.0.0.1:8100"}`, 200)
	post("wda-managed", prefix+`,"remove":true}`, 200)
	saved = config()
	if len(saved.IOSManagedWDA) != 0 || saved.IOSWDA[key] != "http://127.0.0.1:8100" {
		t.Fatalf("removing managed WDA changed the manual route: %#v", saved)
	}
}

func TestLocalPairAcknowledgesAutomaticallyConnectedPhone(t *testing.T) {
	dir := t.TempDir()
	adb := filepath.Join(dir, "adb")
	fake := `#!/bin/sh
case "$*" in
  "pair 192.168.1.10:40150")
    IFS= read -r code
    [ "$code" = 123450 ] || exit 1
    printf 'Enter pairing code: Successfully paired to %s [guid=adb-SERIAL123-Aa0001]\n' "$2";;
  "devices -l")
    printf 'List of devices attached\nadb-SERIAL123-Aa0001._adb-tls-connect._tcp device transport_id:1\n';;
  "-t 1 shell getprop persist.adb.wifi.guid")
    printf 'adb-SERIAL123-Aa0001\n';;
  *) exit 1;;
esac
`
	if err := os.WriteFile(adb, []byte(fake), 0700); err != nil {
		t.Fatal(err)
	}
	ui, err := newLocalUI(&supervisor{defaultADB: adb, configPath: filepath.Join(dir, "settings.json")})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "wails://localhost/local/pair", strings.NewReader(`{"address":"192.168.1.10:40150","code":"123450"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Harness-Local", ui.key)
	w := httptest.NewRecorder()
	ui.ServeHTTP(w, req)
	var data struct{ Paired, Connected bool }
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &data) != nil || !data.Paired || !data.Connected || strings.Contains(w.Body.String(), "123450") {
		t.Fatalf("unexpected pair status: %v %s", w.Code, w.Body)
	}
}
