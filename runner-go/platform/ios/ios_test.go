package ios

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
)

const (
	fixtureUDID = "00008110-1234ABCD5678EF00"
	fixtureApp  = "com.example.harness"
	fixtureWDA  = "http://127.0.0.1:18100"
)

func TestDiscoverParsesCurrentAndLegacyPhysicalDevices(t *testing.T) {
	const inventory = `{
		"info":{"outcome":"success"},
		"result":{"devices":[
			{"identifier":"unrelated-core-device-id","properties":{
				"hardware":{"platform":"iOS","reality":"physical","udid":"00008110-1234ABCD5678EF00","marketingName":"iPhone fixture"},
				"connection":{"transportType":"localNetwork","state":"connected","pairingState":"paired","tunnelIPAddressString":"fd01:0012::4"},
				"state":{"name":" Wireless fixture "},"software":{"osVersionNumber":{"stringValue":"18.4"}}
			}},
			{"hardwareProperties":{"platform":"iPadOS","productType":"iPad13,1","udid":"0123456789abcdef0123456789abcdef01234567"},
			 "connectionProperties":{"transportType":"wired","tunnelState":"disconnected","pairingState":"paired"},
			 "deviceProperties":{"name":"Wired iPad","osVersionNumber":"17.6"}},
			{"hardwareProperties":{"platform":"iOS","productType":"iPhone15,1","udid":"00008110-1234ABCD5678EF01"},
			 "connectionProperties":{"transportType":"localNetwork","tunnelState":"connected","pairingState":"unpaired","tunnelIPAddressString":"fd02::9"}},
			{"hardwareProperties":{"platform":"iOS","productType":"iPhone15,2","udid":"00008110-1234ABCD5678EF02"},
			 "connectionProperties":{"transportType":"localNetwork","tunnelState":"available","pairingState":"paired","tunnelIPAddressString":"fd03::9"}},
			{"hardwareProperties":{"platform":"iOS","productType":"iPhone15,3","udid":"00008110-1234ABCD5678EF03"},
			 "connectionProperties":{"transportType":"localNetwork","tunnelState":"connected","pairingState":"paired","tunnelIPAddressString":"fe80::9%en0"}},
			{"identifier":"simulated","hardwareProperties":{"platform":"iOS","reality":"simulated","udid":"00008110-1234ABCD5678EF04"}},
			{"identifier":"unpaired-without-udid","hardwareProperties":{"platform":"iOS","reality":"physical"}},
			{"identifier":"watch","hardwareProperties":{"platform":"watchOS","reality":"physical","udid":"00008110-1234ABCD5678EF05"}}
		]}
	}`
	var temporaryFile string
	devices, err := discover(context.Background(), func(ctx context.Context, name string, args ...string) error {
		t.Helper()
		if name != "xcrun" || len(args) != 8 || strings.Join(args[:len(args)-1], " ") != "devicectl list devices --quiet --timeout 8 --json-output" {
			t.Fatalf("unexpected inventory command: %s %v", name, args)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("inventory command has no timeout")
		}
		temporaryFile = args[len(args)-1]
		return os.WriteFile(temporaryFile, []byte(inventory), 0600)
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(temporaryFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("inventory temporary file remained: %v", err)
	}
	if len(devices) != 5 {
		t.Fatalf("wanted five physical observations, got %#v", devices)
	}
	want := Device{
		UDID: fixtureUDID, HardwareHash: HardwareHash(fixtureUDID), Name: "Wireless fixture", Model: "iPhone fixture",
		OSVersion: "18.4", Connection: Connected, DebugTransport: "wireless", WDAEndpoint: "http://[fd01:12::4]:8100",
	}
	if devices[0] != want || devices[1].Connection != Connected || devices[1].OSVersion != "17.6" || devices[1].DebugTransport != "usb" ||
		devices[2].Connection != Unauthorized || devices[2].WDAEndpoint != "" ||
		devices[3].Connection != Connected || devices[3].WDAEndpoint != "" || devices[4].WDAEndpoint != "" {
		t.Fatalf("unexpected CoreDevice mapping: %#v", devices)
	}
	if got := HardwareHash(fixtureUDID); got != HardwareHash(strings.ToLower(fixtureUDID)) || len(got) != 64 {
		t.Fatalf("unexpected hardware digest: %s", got)
	}
	if _, err := ParseCoreDeviceDevices([]byte(`{"info":{"outcome":"failed"},"result":{"devices":[]}}`)); err == nil {
		t.Fatal("unsuccessful CoreDevice inventory was accepted")
	}
}

type testTransport func(*http.Request) (*http.Response, error)

func (f testTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func fixtureDevice() Device {
	return Device{UDID: fixtureUDID, HardwareHash: HardwareHash(fixtureUDID), Connection: Connected}
}

func directWDA(t *testing.T, handle http.HandlerFunc) Driver {
	t.Helper()
	return Driver{
		Endpoints: map[string]string{strings.ToLower(fixtureUDID): fixtureWDA},
		transport: testTransport(func(req *http.Request) (*http.Response, error) {
			if req.URL.Scheme+"://"+req.URL.Host != fixtureWDA {
				t.Fatalf("unexpected WDA origin: %s", req.URL)
			}
			recorder := httptest.NewRecorder()
			handle(recorder, req)
			return recorder.Result(), nil
		}),
	}
}

func sendWDA(w http.ResponseWriter, status int, response string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, response)
}

const readyWDA = `{"value":{"ready":true,"os":{"name":"iOS"},"build":{"productBundleIdentifier":"test.runner"}}}`
const screenshotPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT9QAAAAASUVORK5CYII="

func TestDirectWDASessionUsesExactLocatorAndGuardsTap(t *testing.T) {
	ctx := context.Background()
	device := fixtureDevice()
	var routes []string
	foreground := fixtureApp
	driver := directWDA(t, func(w http.ResponseWriter, req *http.Request) {
		route := req.Method + " " + req.URL.Path
		routes = append(routes, route)
		const prefix = "/session/fixture-session"
		switch route {
		case "GET /status":
			sendWDA(w, 200, readyWDA)
		case "POST /session":
			var payload struct {
				Capabilities struct {
					AlwaysMatch map[string]any
					FirstMatch  []map[string]any
				}
			}
			if err := json.NewDecoder(req.Body).Decode(&payload); err != nil ||
				!reflect.DeepEqual(payload.Capabilities.AlwaysMatch, map[string]any{"shouldTerminateApp": false}) ||
				len(payload.Capabilities.FirstMatch) != 1 {
				t.Fatalf("session must be neutral and preserve application: %#v, %v", payload, err)
			}
			sendWDA(w, 200, `{"sessionId":"fixture-session","value":{"sessionId":"fixture-session"}}`)
		case "GET " + prefix:
			sendWDA(w, 200, `{"value":{"sessionId":"fixture-session"}}`)
		case "GET " + prefix + "/wda/activeAppInfo":
			_ = json.NewEncoder(w).Encode(map[string]any{"value": map[string]string{"bundleId": foreground}})
		case "POST " + prefix + "/wda/apps/state":
			sendWDA(w, 200, `{"value":4}`)
		case "GET " + prefix + "/wda/locked":
			sendWDA(w, 200, `{"value":false}`)
		case "POST " + prefix + "/elements":
			var query map[string]string
			_ = json.NewDecoder(req.Body).Decode(&query)
			if query["using"] == "accessibility id" && query["value"] == "Repeated" {
				sendWDA(w, 200, `{"value":[{"`+elementKey+`":"row-1"},{"`+elementKey+`":"row-2"}]}`)
				break
			}
			if query["using"] != "accessibility id" || query["value"] != "Expected label" {
				t.Fatalf("unexpected locator: %v", query)
			}
			sendWDA(w, 200, `{"value":[{"`+elementKey+`":"element-1"}]}`)
		case "POST " + prefix + "/element":
			sendWDA(w, 404, `{"value":{"error":"no such element","message":"private UI diagnostics"}}`)
		case "GET " + prefix + "/element/element-1/displayed":
			sendWDA(w, 200, `{"value":true}`)
		case "GET " + prefix + "/element/element-1/text":
			sendWDA(w, 200, `{"value":"Expected label"}`)
		case "POST " + prefix + "/appium/settings":
			var settings struct{ Settings map[string]int }
			if err := json.NewDecoder(req.Body).Decode(&settings); err != nil ||
				!reflect.DeepEqual(settings.Settings, map[string]int{"screenshotQuality": 0}) {
				t.Fatalf("screenshot did not request PNG: %#v %v", settings, err)
			}
			sendWDA(w, 200, `{"value":{"screenshotQuality":0}}`)
		case "GET " + prefix + "/screenshot":
			sendWDA(w, 200, `{"value":"`+screenshotPNG+`"}`)
		case "POST " + prefix + "/element/element-1/click":
			if foreground != fixtureApp {
				t.Fatal("tap escaped the target app")
			}
			sendWDA(w, 200, `{"value":null}`)
		case "DELETE " + prefix:
			sendWDA(w, 404, `{"value":{"error":"invalid session id","message":"old session"}}`)
		default:
			t.Fatalf("unexpected WDA call: %s", route)
		}
	})
	s, err := driver.OpenSession(ctx, device, fixtureApp)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := driver.AttachSession(ctx, device, fixtureApp, s.ID); err != nil {
		t.Fatal(err)
	}
	if id, err := s.FindUnique(ctx, "accessibility id", "Expected label"); id != "element-1" || err != nil {
		t.Fatalf("lookup: %q %v", id, err)
	}
	if ids, err := s.FindAll(ctx, "accessibility id", "Repeated"); err != nil || !reflect.DeepEqual(ids, []string{"row-1", "row-2"}) {
		t.Fatalf("read candidates %v %v", ids, err)
	}
	if id, err := s.FindUnique(ctx, "accessibility id", "Repeated"); err != nil || id != "" {
		t.Fatalf("ambiguous tap %q %v", id, err)
	}
	if id, err := s.Find(ctx, "accessibility id", "Missing label"); id != "" || err != nil {
		t.Fatalf("missing element: %q %v", id, err)
	}
	if displayed, err := s.Displayed(ctx, "element-1"); !displayed || err != nil {
		t.Fatalf("visibility: %v %v", displayed, err)
	}
	if value, err := s.Text(ctx, "element-1"); value != "Expected label" || err != nil {
		t.Fatalf("text: %q %v", value, err)
	}
	if state, err := s.AppState(ctx); state != 4 || err != nil {
		t.Fatalf("app state: %v %v", state, err)
	}
	if locked, err := s.IsLocked(ctx); locked || err != nil {
		t.Fatalf("lock state: %v %v", locked, err)
	}
	if screenshot, err := s.Screenshot(ctx); screenshot != screenshotPNG || err != nil {
		t.Fatalf("screenshot: %q %v", screenshot, err)
	}
	foreground = "com.apple.springboard"
	if err := s.Tap(ctx, "element-1"); !errors.Is(err, ErrAppNotForeground) {
		t.Fatalf("non-target tap: %v", err)
	}
	foreground = fixtureApp
	if err := s.Tap(ctx, "element-1"); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	wantTail := []string{
		"GET /session/fixture-session/wda/activeAppInfo",
		"GET /session/fixture-session/wda/activeAppInfo",
		"POST /session/fixture-session/element/element-1/click",
		"DELETE /session/fixture-session",
	}
	if !reflect.DeepEqual(routes[len(routes)-len(wantTail):], wantTail) {
		t.Fatalf("unsafe mutation sequence: %v", routes)
	}
}

func TestWDAFailsClosedAcrossAddressesAndAnExistingSession(t *testing.T) {
	ctx := context.Background()
	device := fixtureDevice()
	calls := 0
	driver := directWDA(t, func(w http.ResponseWriter, req *http.Request) {
		calls++
		if req.URL.Path != "/status" {
			t.Fatalf("session belonging to another process was replaced: %s", req.URL.Path)
		}
		sendWDA(w, 200, `{"sessionId":"unknown-existing","value":{"ready":true,"os":{"name":"iOS"},"build":{"productBundleIdentifier":"test.runner"}}}`)
	})
	if _, err := driver.OpenSession(ctx, device, fixtureApp); !errors.Is(err, ErrSessionInUse) {
		t.Fatalf("unknown active session: %v", err)
	}
	driver.Endpoints = map[string]string{fixtureUDID: "http://203.0.113.1:8100"}
	if err := driver.Probe(ctx, device); err == nil || calls != 1 {
		t.Fatalf("non-local configured endpoint: %v (%d calls)", err, calls)
	}
	device.Connection = Unauthorized
	if err := driver.Probe(ctx, device); !errors.Is(err, ErrEndpointUnavailable) {
		t.Fatalf("unpaired device: %v", err)
	}
	redirect := directWDA(t, func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/status" {
			t.Fatalf("unsafe WDA redirect followed to %s", req.URL)
		}
		w.Header().Set("Location", "http://127.0.0.1:18100/other")
		sendWDA(w, 302, `{"value":null}`)
	})
	if err := redirect.Probe(ctx, fixtureDevice()); err == nil {
		t.Fatal("redirecting WDA endpoint passed validation")
	}
}

func TestLocatorsTranslateAppiumStrategiesToDirectWDA(t *testing.T) {
	for from, to := range map[string]string{
		"-ios predicate string": "predicate string", "-ios class chain": "class chain", "accessibility id": "accessibility id",
	} {
		value, err := locator(from, "target")
		if err != nil || value["using"] != to {
			t.Fatalf("locator %q translated to %v, %v", from, value, err)
		}
	}
	if _, err := locator("-android uiautomator", "target"); err == nil {
		t.Fatal("Android locator accepted by iOS driver")
	}
}

func TestInstalledBuildAndTestFlightUseExactAssignedDevice(t *testing.T) {
	ctx := context.Background()
	device := fixtureDevice()
	runInventory := func(output string) runCommand {
		return func(ctx context.Context, name string, args ...string) error {
			t.Helper()
			if name != "xcrun" ||
				strings.Join(args[:len(args)-1], " ") != "devicectl device info apps --device "+fixtureUDID+
					" --include-all-apps --bundle-id "+fixtureApp+" --quiet --timeout 8 --json-output" {
				t.Fatalf("unexpected app inventory arguments: %s %v", name, args)
			}
			return os.WriteFile(args[len(args)-1], []byte(output), 0600)
		}
	}
	build, err := readInstalledBuild(ctx, device, fixtureApp, runInventory(`{"info":{"outcome":"success"},"result":{"apps":[
		{"bundleIdentifier":"com.example.harness.other","version":"9.9","bundleVersion":"999"},
		{"bundleIdentifier":"com.example.harness","version":"1.2","bundleVersion":"67"}
	]}}`))
	if err != nil || build == nil || *build != (InstalledBuild{Version: "1.2", Build: "67"}) {
		t.Fatalf("incorrect selected build: %#v %v", build, err)
	}
	if build, err := readInstalledBuild(ctx, device, fixtureApp, runInventory(`{"info":{"outcome":"success"},"result":{"apps":[]}}`)); err != nil || build != nil {
		t.Fatalf("absent app: %#v %v", build, err)
	}
	if _, err := readInstalledBuild(ctx, device, fixtureApp, runInventory(`{"info":{"outcome":"success"},"result":{"apps":[
		{"bundleIdentifier":"com.example.harness","version":"1.2","bundleVersion":"67"},
		{"bundleIdentifier":"com.example.harness","version":"1.2","bundleVersion":"68"}
	]}}`)); err == nil {
		t.Fatal("ambiguous inventory was accepted")
	}
	invite := "https://testflight.apple.com/join/QAabc123"
	calls := 0
	runInvite := func(ctx context.Context, name string, args ...string) error {
		t.Helper()
		calls++
		if name != "xcrun" ||
			strings.Join(args, " ") != "devicectl device process openURL --device "+fixtureUDID+" "+invite+" --quiet --timeout 8" {
			t.Fatalf("unexpected invite arguments: %s %v", name, args)
		}
		return nil
	}
	if err := openTestFlight(ctx, device, invite, runInvite); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{invite + "?data=fixture", "https://example.test/join/QAabc123", "http://testflight.apple.com/join/QAabc123"} {
		if err := openTestFlight(ctx, device, invalid, runInvite); err == nil {
			t.Fatalf("invalid invitation accepted: %q", invalid)
		}
	}
	device.HardwareHash = strings.Repeat("b", 64)
	if err := openTestFlight(ctx, device, invite, runInvite); err == nil || calls != 1 {
		t.Fatalf("other device accepted: %v (%d calls)", err, calls)
	}
}

func TestWDAOnlyClicksAnExactUniqueAlertButton(t *testing.T) {
	ctx := context.Background()
	const expectedText = "Optional notification"
	text, buttons, clicked := "", []string{"Close", "Close"}, 0
	driver := directWDA(t, func(w http.ResponseWriter, req *http.Request) {
		switch req.Method + " " + req.URL.Path {
		case "GET /session/alert-fixture/alert/text":
			if text == "" {
				sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"value": text})
		case "GET /session/alert-fixture/wda/alert/buttons":
			_ = json.NewEncoder(w).Encode(map[string]any{"value": buttons})
		case "POST /session/alert-fixture/alert/accept":
			var input map[string]string
			if err := json.NewDecoder(req.Body).Decode(&input); err != nil ||
				!reflect.DeepEqual(input, map[string]string{"name": "Close"}) {
				t.Fatalf("alert button was not explicit: %#v %v", input, err)
			}
			clicked++
			sendWDA(w, 200, `{"value":null}`)
		default:
			t.Fatalf("unexpected WDA alert call: %s %s", req.Method, req.URL.Path)
		}
	})
	session, err := driver.connection(fixtureDevice())
	if err != nil {
		t.Fatal(err)
	}
	session.ID = "alert-fixture"
	if alert, err := session.Alert(ctx); alert != nil || err != nil {
		t.Fatalf("missing alert: %#v %v", alert, err)
	}
	text = "Unrelated request"
	if err := session.ClickAlert(ctx, "Close", expectedText); err == nil {
		t.Fatal("incorrect alert text was accepted")
	}
	text = expectedText
	if err := session.ClickAlert(ctx, "Close", expectedText); err == nil {
		t.Fatal("ambiguous alert button was accepted")
	}
	buttons = []string{"Close", "Deny"}
	if err := session.ClickAlert(ctx, "Close", expectedText); err != nil || clicked != 1 {
		t.Fatalf("expected one click for the configured alert: %d, %v", clicked, err)
	}
	text = "Should we continue?"
	buttons = []string{"Close", "Allow once"}
	if err := session.ClickAlert(ctx, "Close", text); err == nil || clicked != 1 {
		t.Fatalf("protected native prompt was clicked: %v", err)
	}
}

func TestPairedBootedIPhoneCanOpenIdleWirelessTunnel(t *testing.T) {
	for _, matching := range []bool{true, false} {
		candidate := fixtureUDID
		if !matching {
			candidate = "00008110-1234ABCD5678EF01"
		}
		list := `{"info":{"outcome":"success"},"result":{"devices":[{"properties":{"hardware":{"platform":"iOS","reality":"physical","udid":"` + fixtureUDID + `"},"connection":{"state":"disconnected","pairingState":"paired","transportType":"localNetwork"},"state":{"bootState":"booted"}}}]}}`
		detail := `{"info":{"outcome":"success"},"result":{"properties":{"hardware":{"reality":"physical","udid":"` + candidate + `"},"connection":{"state":"connected","pairingState":"paired","transportType":"localNetwork","tunnelIPAddressString":"fd11:24::1"}}}}`
		devices, err := discover(context.Background(), func(_ context.Context, name string, args ...string) error {
			text := list
			if len(args) > 5 && args[1] == "device" && args[2] == "info" && args[3] == "details" && args[5] == fixtureUDID {
				text = detail
			}
			return os.WriteFile(args[len(args)-1], []byte(text), 0600)
		})
		if err != nil || len(devices) != 1 {
			t.Fatalf("discover devices=%+v error=%v", devices, err)
		}
		if matching && (devices[0].Connection != Connected || devices[0].WDAEndpoint != "http://[fd11:24::1]:8100") {
			t.Fatalf("verified tunnel was not established: %+v", devices[0])
		}
		if !matching && (devices[0].Connection != Offline || devices[0].WDAEndpoint != "") {
			t.Fatalf("foreign detail was used: %+v", devices[0])
		}
	}
}

func TestWirelessSelectionOnlyWarmsChosenPairedIPhone(t *testing.T) {
	hash := HardwareHash(fixtureUDID)
	for _, tc := range []struct {
		name            string
		hold, requested []string
		booted          bool
		want            int
	}{
		{"another Runner owns this phone", []string{hash}, nil, true, 0},
		{"operator selected this non-booted listing", nil, []string{hash}, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			boot := "unknown"
			if tc.booted {
				boot = "booted"
			}
			list := `{"info":{"outcome":"success"},"result":{"devices":[{"properties":{"hardware":{"platform":"iOS","reality":"physical","udid":"` + fixtureUDID + `"},"connection":{"state":"disconnected","pairingState":"paired","transportType":"localNetwork"},"state":{"bootState":"` + boot + `"}}}]}}`
			calls := 0
			_, err := discoverWithPolicy(t.Context(), func(_ context.Context, _ string, args ...string) error {
				if args[1] == "device" {
					calls++
					if args[5] != fixtureUDID {
						t.Errorf("wrong target: %v", args)
					}
				}
				return os.WriteFile(args[len(args)-1], []byte(list), 0600)
			}, tc.hold, tc.requested, 0, false)
			if err != nil || calls != tc.want {
				t.Fatalf("detail reads=%d, error=%v", calls, err)
			}
		})
	}
}

func TestParallelPhonesRejectSharedWDAAddressBeforeIO(t *testing.T) {
	first := fixtureDevice()
	second := first
	second.UDID = "00008030-9988776655443322"
	second.HardwareHash = HardwareHash(second.UDID)
	unrelated := first
	unrelated.UDID = "00008030-9988776655443399"
	unrelated.HardwareHash = HardwareHash(unrelated.UDID)
	for _, address := range []string{"http://127.0.0.1:8100", "http://LOCALHOST:08100/", "http://[::1]:8100", "http://[::ffff:127.0.0.1]:8100"} {
		t.Run(address, func(t *testing.T) {
			driver := Driver{Endpoints: map[string]string{
				strings.ToLower(first.UDID): "http://127.0.0.1:8100",
				second.HardwareHash:         address, unrelated.UDID: "http://127.0.0.1:8101",
			}, transport: testTransport(func(*http.Request) (*http.Response, error) {
				t.Error("contacted WDA before validating endpoint ownership")
				return nil, errors.New("unexpected request")
			})}
			checkConflict := func(err error) {
				t.Helper()
				if err == nil || !strings.Contains(err.Error(), first.HardwareHash[:8]) || !strings.Contains(err.Error(), second.HardwareHash[:8]) {
					t.Fatal("conflict did not identify both devices", err)
				}
			}
			checkConflict(driver.CheckEndpointBindings())
			done := make(chan error, 2)
			for _, device := range []Device{first, second} {
				go func() {
					_, err := driver.OpenSession(t.Context(), device, fixtureApp)
					done <- err
				}()
			}
			checkConflict(<-done)
			checkConflict(<-done)
			if url, err := driver.endpoint(unrelated); err != nil || url != "http://127.0.0.1:8101" {
				t.Fatal("unrelated WDA blocked", url, err)
			}
		})
	}
	driver := Driver{Endpoints: map[string]string{
		first.UDID: "http://localhost:8100/", first.HardwareHash: "http://127.0.0.1:8100",
	}}
	if err := driver.CheckEndpointBindings(); err != nil {
		t.Fatal("UDID and hash aliases of one phone conflicted", err)
	}
	driver.Endpoints[first.HardwareHash] = "http://127.0.0.1:8101"
	if err := driver.CheckEndpointBindings(); err == nil {
		t.Fatal("two different forwards configured for one phone")
	}
}
