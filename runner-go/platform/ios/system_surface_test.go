package ios

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestScopedWDAPermissionUsesSystemAlertElementAndRevalidates(t *testing.T) {
	const title = "“Demo” Would Like to Access the Microphone"
	var strip bytes.Buffer
	if err := png.Encode(&strip, image.NewRGBA(image.Rect(0, 0, 4, 2))); err != nil {
		t.Fatal(err)
	}
	stripPNG := base64.StdEncoding.EncodeToString(strip.Bytes())
	owner, heading, deny := springBoard, title, "Don’t Allow"
	allow := "Allow"
	foreign, locked, switchOnCapture := false, false, false
	onlySpringBoard, appState := false, 4
	clicks, captures := 0, 0
	d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		var result any
		switch route := strings.TrimPrefix(r.URL.Path, "/session/fixture"); route {
		case "/appium/settings":
			var settings struct{ Settings map[string]bool }
			if json.NewDecoder(r.Body).Decode(&settings) != nil || len(settings.Settings) != 1 || !settings.Settings["respectSystemAlerts"] {
				t.Fatal("unscoped WDA settings")
			}
			result = map[string]bool{"respectSystemAlerts": true}
		case "/wda/activeAppInfo":
			result = map[string]any{"bundleId": owner}
		case "/wda/locked":
			result = locked
		case "/wda/apps/state":
			result = appState
		case "/wda/apps/list":
			list := []activeProcess{{fixtureApp, 12}, {springBoard, 10}}
			if onlySpringBoard {
				list = list[1:]
			}
			if foreign {
				list = append(list, activeProcess{"com.other.foreground", 44})
			}
			result = list
		case "/elements":
			var q map[string]string
			_ = json.NewDecoder(r.Body).Decode(&q)
			if q["using"] != "predicate string" || !strings.Contains(q["value"], "XCUIElementTypeAlert") {
				t.Fatal(q)
			}
			result = []map[string]string{{elementKey: "sys-alert"}}
		case "/element/sys-alert/attribute/label":
			result = heading
		case "/element/sys-alert/elements":
			var query map[string]string
			_ = json.NewDecoder(r.Body).Decode(&query)
			if strings.Contains(query["value"], "StaticText") {
				result = []map[string]string{{elementKey: "title-text"}}
			} else {
				result = []map[string]string{{elementKey: "yes"}, {elementKey: "no"}}
			}
		case "/element/title-text/attribute/label":
			result = heading
		case "/element/yes/attribute/label":
			result = allow
		case "/element/no/attribute/label":
			result = deny
		case "/element/no/click":
			clicks++
		case "/element/title-text/screenshot", "/element/yes/screenshot", "/element/no/screenshot":
			captures++
			result = stripPNG
			if switchOnCapture {
				heading = "Other title"
			}
		default:
			t.Fatalf("unexpected route %s", route)
		}
		json.NewEncoder(w).Encode(map[string]any{"value": result})
	})
	s := &Session{client: &http.Client{Transport: d.transport}, ID: "fixture", appID: fixtureApp, base: fixtureWDA}
	name := "Demo"
	s.targetName.Store(&name)
	ctx := context.Background()
	text, buttons, err := s.PermissionDialog(ctx, fixtureApp)
	if err != nil || text != title || !slices.Equal(buttons, []string{"Allow", "Don’t Allow"}) {
		t.Fatalf("frame %q %v %v", text, buttons, err)
	}
	if err := s.ChoosePermission(ctx, fixtureApp, title, "Don’t Allow"); err != nil || clicks != 1 {
		t.Fatal(err, clicks)
	}
	onlySpringBoard = true
	assertSingleton := func(want bool) {
		t.Helper()
		text, _, err := s.PermissionDialog(ctx, fixtureApp)
		if err != nil || (text == title) != want {
			t.Fatalf("SpringBoard-only active list: got %q err=%v want %t", text, err, want)
		}
	}
	assertSingleton(false)
	owner = fixtureApp
	if _, err := s.Foreground(ctx); err != nil {
		t.Fatal(err)
	}
	owner = springBoard
	assertSingleton(true)
	appState = 3
	assertSingleton(false)
	appState, owner = 4, "com.other.foreground"
	if _, err := s.Foreground(ctx); err != nil {
		t.Fatal(err)
	}
	owner = springBoard
	assertSingleton(false)
	onlySpringBoard = false
	deny = "Allow"
	if err := s.ChoosePermission(ctx, fixtureApp, title, "Allow"); err == nil || clicks != 1 {
		t.Fatal("duplicate choices acted upon")
	}
	deny = "Don’t Allow"
	if data, err := s.PermissionScreenshot(ctx, fixtureApp, title); err != nil || len(data) == 0 || captures != 3 {
		t.Fatal("element screenshot", err)
	}
	switchOnCapture = true
	if data, err := s.PermissionScreenshot(ctx, fixtureApp, title); err == nil || len(data) != 0 {
		t.Fatal("changed alert screenshot leaked")
	}
	for _, mode := range []string{"app impersonates OS", "other requester", "another app active", "lock screen", "caller supplies another bundle", "biometric prompt"} {
		owner, heading, foreign, locked = springBoard, title, false, false
		app := fixtureApp
		switch mode {
		case "app impersonates OS":
			owner = fixtureApp
		case "other requester":
			heading = "“Other app” Would Like to Access the Microphone"
		case "another app active":
			foreign = true
		case "lock screen":
			locked = true
		case "caller supplies another bundle":
			app = "com.other"
		case "biometric prompt":
			heading = "Allow “Demo” to use Face ID?"
		}
		if err := s.ChoosePermission(ctx, app, heading, "Don’t Allow"); err == nil || clicks != 1 {
			t.Fatal(mode, err, clicks)
		}
	}
	// Native ownership, the receiving app and the exact negative choice must all agree.
	owner, foreign, locked, allow, deny = springBoard, false, false, "允许粘贴", "不允许粘贴"
	heading = "“Demo”想从“私有设备”粘贴"
	before := clicks
	for _, tc := range []struct {
		title, owner, choice string
		want                 bool
	}{
		{"“Other”想从“Demo”粘贴", springBoard, deny, false},
		{heading, fixtureApp, deny, false},
		{heading, springBoard, allow, false},
		{heading, springBoard, deny, true},
	} {
		heading, owner = tc.title, tc.owner
		done, err := s.DeclinePaste(ctx, fixtureApp, tc.title, tc.choice)
		if err != nil || done != tc.want {
			t.Fatal(tc, done, err)
		}
	}
	if clicks != before+1 {
		t.Fatal("unexpected native dispatch count", clicks-before)
	}

}

func TestScopedWDAPickerTargetsOnlyExactVisibleItemAndOpaquePickerHandsOff(t *testing.T) {
	for _, test := range []struct{ kind, owner string }{{"photo", "com.apple.mobileslideshow.photospicker"}, {"file", "com.apple.DocumentManager.DocumentsUIService"}} {
		t.Run(test.kind, func(t *testing.T) {
			const label = "case-fixture.jpg"
			active := test.owner
			root := "auto"
			queryable := false
			count, clicks, queries := 1, 0, 0
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
				var value any
				switch route := strings.TrimPrefix(r.URL.Path, "/session/fixture"); route {
				case "/wda/activeAppInfo":
					reported := active
					if queryable && root == test.owner {
						reported = test.owner
					}
					value = map[string]any{"bundleId": reported}
				case "/appium/settings":
					if r.Method == http.MethodPost {
						var body struct{ Settings map[string]string }
						if json.NewDecoder(r.Body).Decode(&body) != nil {
							t.Fatal("bad WDA root setting")
						}
						root = body.Settings["defaultActiveApplication"]
					}
					value = map[string]string{"defaultActiveApplication": root}
				case "/alert/text":
					sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
					return
				case "/wda/locked":
					value = false
				case "/wda/apps/state":
					value = 4
				case "/wda/apps/list":
					value = []activeProcess{{fixtureApp, 21}, {test.owner, 22}}
				case "/elements":
					queries++
					var q map[string]string
					_ = json.NewDecoder(r.Body).Decode(&q)
					if q["using"] != "xpath" || !strings.Contains(q["value"], "@label='"+label+"'") || !strings.Contains(q["value"], "@visible='true'") {
						t.Fatal(q)
					}
					matches := make([]map[string]string, count)
					for i := range matches {
						matches[i] = map[string]string{elementKey: "item"}
					}
					value = matches
				case "/element/item/click":
					clicks++
				default:
					t.Fatalf("unexpected route %s", route)
				}
				json.NewEncoder(w).Encode(map[string]any{"value": value})
			})
			s := &Session{client: &http.Client{Transport: d.transport}, ID: "fixture", appID: fixtureApp, base: fixtureWDA}
			ctx := context.Background()
			visible, matches, err := s.PickerItems(ctx, fixtureApp, test.kind, label)
			if !visible || matches != 1 || err != nil {
				t.Fatal(visible, matches, err)
			}
			if err := s.ChoosePickerItem(ctx, fixtureApp, test.kind, label); err != nil || clicks != 1 {
				t.Fatal(err, clicks)
			}
			count = 2
			if err := s.ChoosePickerItem(ctx, fixtureApp, test.kind, label); err == nil || clicks != 1 {
				t.Fatal("duplicate tapped")
			}
			before := queries
			visible, matches, err = s.PickerItems(ctx, fixtureApp, test.kind, "")
			if !visible || matches != 0 || err != nil || queries != before {
				t.Fatal("unlabelled items inspected")
			}
			active = fixtureApp
			visible, matches, err = s.PickerItems(ctx, fixtureApp, test.kind, label)
			if !visible || matches != 0 || err != nil || queries != before {
				t.Fatal("opaque embedded picker must require handoff")
			}
			count, queryable = 1, true
			if err := s.ChoosePickerItem(ctx, fixtureApp, test.kind, label); err != nil || clicks != 2 || root != "auto" {
				t.Fatal("verified service root was not selected and restored", err, clicks, root)
			}
		})
	}
}
