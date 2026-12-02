package android

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestExtendedSelectorsUseHandsetInterpreter(t *testing.T) {
	cases := []Locator{
		{"xpath", `//*[@content-desc="验证码登录" or @text="验证码登录"]`},
		{"-android uiautomator", `new UiSelector().className("android.widget.EditText").enabled(true).instance(1)`},
		{"-android uiautomator", `new UiSelector().text("获取验证码");new UiSelector().description("发送短信")`},
	}
	for _, target := range cases {
		t.Run(target.Value, func(t *testing.T) {
			if !NeedsExtendedUI(target) {
				t.Fatal("selector was incorrectly routed to the local shortcut")
			}
			f := fixture{serial: testSerial, foreground: activities}
			ctx := context.Background()
			s, err := f.driver().Bind(ctx, service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			mux := http.NewServeMux()
			mux.HandleFunc("POST /session/test/elements", func(w http.ResponseWriter, r *http.Request) {
				var got struct{ Strategy, Selector string }
				if err := json.NewDecoder(r.Body).Decode(&got); err != nil || got.Strategy != target.Using || got.Selector != target.Value {
					t.Errorf("unexpected locator on the wire: %+v, %v", got, err)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"value": []map[string]string{
					{"element-6066-11e4-a52e-4f735466cecf": "foreign"}, {"element-6066-11e4-a52e-4f735466cecf": "field"},
				}})
			})
			for endpoint, value := range map[string]any{
				"foreign/attribute/package": "com.android.systemui", "field/attribute/package": appID,
				"field/rect":                map[string]int{"x": 10, "y": 20, "width": 40, "height": 10},
				"field/attribute/displayed": "true", "field/attribute/enabled": "true", "field/text": "测试",
			} {
				mux.HandleFunc("GET /session/test/element/"+endpoint, func(w http.ResponseWriter, _ *http.Request) {
					_ = json.NewEncoder(w).Encode(map[string]any{"value": value})
				})
			}
			server := httptest.NewServer(mux)
			defer server.Close()
			s.extended = &extendedUI{client: server.Client(), url: server.URL, id: "test"}
			nodes, err := s.FindAll(ctx, appID, target)
			if err != nil || len(nodes) != 1 || nodes[0].PackageName != appID || nodes[0].Text != "测试" || nodes[0].Bounds != (Bounds{10, 20, 50, 30}) {
				t.Fatalf("unexpected matches: %+v, %v", nodes, err)
			}
		})
	}
	for _, local := range []Locator{
		{"id", "login"}, {"accessibility id", "验证码登录"},
		{"-android uiautomator", `new UiSelector().text("登录");new UiSelector().description("登录")`},
		{"-android uiautomator", `new UiSelector().className("android.widget.EditText").enabled(true).focusable(true).instance(0)`},
	} {
		if NeedsExtendedUI(local) {
			t.Errorf("unnecessarily starting UiAutomator2 for %+v", local)
		}
	}
}

func TestEmptyAndroidQueryRequiresVisibleAppEvidence(t *testing.T) {
	ctx := context.Background()
	f := fixture{serial: testSerial, foreground: activities}
	raw := "<hierarchy/>"
	refs := "[]"
	mux := http.NewServeMux()
	mux.HandleFunc("POST /session/test/elements", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"value":` + refs + `}`))
	})
	mux.HandleFunc("GET /session/test/source", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"value": raw})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	s, err := f.driver().Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	s.extended = &extendedUI{id: "test", url: srv.URL, client: srv.Client()}
	for _, test := range []struct {
		xml      string
		readable bool
	}{
		{"<hierarchy/>", false},
		{strings.ReplaceAll(tree, appID, "com.android.systemui"), false},
		{tree, true},
	} {
		raw = test.xml
		for _, locator := range []Locator{{"id", "absent"}, {"xpath", "//*[@text='absent']"}} {
			matches, err := s.FindAll(ctx, appID, locator)
			if len(matches) != 0 || (test.readable && err != nil) || (!test.readable && !errors.Is(err, ErrUI)) {
				t.Fatalf("%s readable=%v, matches=%v err=%v", locator.Using, test.readable, matches, err)
			}
		}
	}
	refs = "null"
	if _, err := s.FindAll(ctx, appID, Locator{"xpath", "//*"}); !errors.Is(err, ErrUI) {
		t.Fatalf("null was treated as a valid response: %v", err)
	}
}

func TestExtendedDriverFailuresDistinguishLostSessionsFromRetryableReadsAndInvalidSelectors(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
		want   error
	}{
		{404, "invalid session id", ErrExtendedSessionLost}, {404, "stale element reference", ErrUI}, {500, "unknown error", ErrUI}, {400, "invalid selector", ErrLocator},
	} {
		t.Run(tc.code, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_ = json.NewEncoder(w).Encode(map[string]any{"value": map[string]string{"error": tc.code}})
			}))
			defer server.Close()
			u := extendedUI{client: server.Client(), url: server.URL}
			if err := u.request(context.Background(), "GET", "/source", nil, nil); !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
}

func TestFrozenHelperOnlyRestartsAfterTwoUninterruptedReadTimeouts(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			<-r.Context().Done()
			return
		}
		_, _ = w.Write([]byte("{\"value\":null}"))
	}))
	defer srv.Close()
	u := extendedUI{url: srv.URL, client: &http.Client{Timeout: 30 * time.Millisecond}}
	ctx := context.Background()
	if err := u.read(ctx, "POST", "/slow", nil, nil); err == nil || errors.Is(err, ErrExtendedSessionLost) {
		t.Fatal("one slow read must not trigger recovery")
	}
	if err := u.read(ctx, "GET", "/ok", nil, nil); err != nil || u.readFailures != 0 {
		t.Fatal("healthy response did not reset count")
	}
	early, cancel := context.WithTimeout(ctx, time.Millisecond)
	defer cancel()
	_ = u.read(early, "POST", "/slow", nil, nil)
	if u.readFailures != 0 {
		t.Fatal("step deadline treated as frozen helper")
	}
	for i := 0; i < 2; i++ {
		err := u.read(ctx, "POST", "/slow", nil, nil)
		if errors.Is(err, ErrExtendedSessionLost) != (i == 1) {
			t.Fatalf("probe %d: %v", i, err)
		}
	}
}

func TestUnavailableExtendedSourceCanFallBackToFreshAndroidEvidence(t *testing.T) {
	for _, test := range []struct {
		name        string
		closeStatus int
		timeout     bool
		complex     bool
	}{
		{name: "released session", closeStatus: http.StatusOK},
		{name: "repeated read timeout", closeStatus: http.StatusOK, timeout: true},
		{name: "release unconfirmed", closeStatus: http.StatusServiceUnavailable},
		{name: "complex selector cannot be verified by the native tree", closeStatus: http.StatusOK, complex: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.HandleFunc("POST /session/lost/elements", func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"value":[]}`))
			})
			mux.HandleFunc("GET /session/lost/source", func(w http.ResponseWriter, r *http.Request) {
				if test.timeout {
					<-r.Context().Done()
					return
				}
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"value":{"error":"invalid session id"}}`))
			})
			mux.HandleFunc("DELETE /session/lost", func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(test.closeStatus)
				_, _ = w.Write([]byte(`{"value":null}`))
			})
			helper := httptest.NewServer(mux)
			defer helper.Close()
			reads := 0
			f := fixture{serial: testSerial, foreground: activities, onDump: func() { reads++ }}
			driver := f.driver()
			driver.options.Run = func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
				if strings.Join(args, " ") == "-t 41 forward --remove tcp:12345" {
					return nil, nil
				}
				return f.run(ctx, limit, binary, args...)
			}
			ctx := context.Background()
			s, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			httpClient := helper.Client()
			httpClient.Timeout = 150 * time.Millisecond
			s.extended = &extendedUI{client: httpClient, url: helper.URL, port: "12345", id: "lost"}
			target := Locator{Using: "id", Value: "status"}
			if test.complex {
				target = Locator{Using: "xpath", Value: `//*[@text="不存在"]`}
			}
			if test.timeout {
				nodes, err := s.FindAll(ctx, appID, target)
				if err == nil || errors.Is(err, ErrExtendedSessionLost) || len(nodes) != 0 || reads != 0 {
					t.Fatalf("single slow read unexpectedly replaced the source: %v %v reads=%d", nodes, err, reads)
				}
			}
			nodes, err := s.FindAll(ctx, appID, target)
			if test.closeStatus == http.StatusOK && !test.complex {
				if err != nil || len(nodes) != 1 || nodes[0].Text != "已确认" || reads != 1 {
					t.Fatalf("native result=%v error=%v reads=%d", nodes, err, reads)
				}
			} else if !errors.Is(err, ErrExtendedSessionLost) || len(nodes) != 0 || (test.complex && reads != 1) ||
				(test.closeStatus != http.StatusOK && reads != 0) {
				t.Fatalf("unverified result from lost reader: nodes=%v error=%v reads=%d", nodes, err, reads)
			}
		})
	}
}

func TestInterruptedHelperRepliesRecoverWithoutDisconnectingADB(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/broken":
			conn, _, _ := w.(http.Hijacker).Hijack()
			conn.Close()
		case "/unavailable":
			http.Error(w, "temporarily unavailable", 503)
		case "/absent":
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"value":{"error":"no such element"}}`))
		default:
			_, _ = w.Write([]byte(`{"value":[]}`))
		}
	}))
	defer srv.Close()
	u := extendedUI{url: srv.URL, client: srv.Client(), exited: make(chan struct{})}
	for _, probe := range []struct {
		path string
		lost bool
	}{
		{"/broken", false}, {"/ok", false}, {"/broken", false}, {"/absent", false},
		{"/unavailable", false}, {"/broken", true},
	} {
		err := u.read(context.Background(), "GET", probe.path, nil, nil)
		if errors.Is(err, ErrExtendedSessionLost) != probe.lost {
			t.Fatalf("read %s: %v, want lost=%v", probe.path, err, probe.lost)
		}
	}
}
