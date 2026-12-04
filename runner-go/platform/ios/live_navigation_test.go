package ios

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestLiveNavigationIOSTabs(t *testing.T) {
	const app = "com.example.target"
	const button = `<XCUIElementTypeButton type="XCUIElementTypeButton" label="我的" enabled="true" visible="true"/>`
	const bar = `<XCUIElementTypeTabBar type="XCUIElementTypeTabBar" enabled="true" visible="true">` + button + `</XCUIElementTypeTabBar>`
	const tree = `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Target" bundleId="com.example.target" visible="true">
<XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true">` + bar + `</XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`
	for _, tc := range []struct {
		name, raw, foregroundName string
		want                      bool
	}{
		{"native", tree, "", true},
		{"native with ordinary same-name button", strings.Replace(tree, bar, bar+button, 1), "", true},
		{"verified foreground name", strings.Replace(tree, `bundleId="com.example.target"`, "", 1), "Target", true},
		{"wrong bundle even with same name", strings.Replace(tree, app, "com.other.app", 1), "Target", false},
		{"unverified app", strings.Replace(tree, `bundleId="com.example.target"`, "", 1), "", false},
		{"only ordinary button", strings.Replace(tree, bar, button, 1), "", false},
		{"hidden tab", strings.Replace(tree, button, strings.Replace(button, `visible="true"`, `visible="false"`, 1), 1), "", false},
		{"already selected", strings.Replace(tree, button, strings.Replace(button, "/>", ` value="1"/>`, 1), 1), "", false},
		{"unknown selection value", strings.Replace(tree, button, strings.Replace(button, "/>", ` value="6"/>`, 1), 1), "", false},
		{"duplicate", strings.Replace(tree, button, button+button, 1), "", false},
		{"second bar", strings.Replace(tree, bar, bar+bar, 1), "", false},
		{"unsafe", strings.ReplaceAll(tree, "我的", "付款"), "", false},
		{"content", strings.ReplaceAll(tree, "我的", "我的录音 12345"), "", false},
		{"form", strings.Replace(tree, bar, bar+`<XCUIElementTypeTextField type="XCUIElementTypeTextField" visible="true"/>`, 1), "", false},
		{"web", strings.Replace(tree, bar, bar+`<XCUIElementTypeWebView type="XCUIElementTypeWebView" visible="true"/>`, 1), "", false},
		{"alert", strings.Replace(tree, bar, bar+`<XCUIElementTypeSheet type="XCUIElementTypeSheet" visible="true"/>`, 1), "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tabs := iosNavigationTabs(tc.raw, app, tc.foregroundName)
			loc, ok := tabs["我的"]
			if ok != tc.want || len(tabs) > 1 || ok && (loc.Using != "-ios class chain" ||
				!strings.Contains(loc.Value, "TabBar[") || !strings.Contains(loc.Value, "/XCUIElementTypeButton[") ||
				!strings.Contains(loc.Value, "selected == 0 AND label == '我的'")) {
				t.Fatalf("observed %+v", tabs)
			}
		})
	}
}

func TestLiveNavigationChecksNativeHittabilityBeforeOfferingIOSTab(t *testing.T) {
	const raw = `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="com.example.target" visible="true"><XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true"><XCUIElementTypeTabBar type="XCUIElementTypeTabBar" enabled="true" visible="true"><XCUIElementTypeButton type="XCUIElementTypeButton" visible="true" enabled="true" label="我的"/></XCUIElementTypeTabBar></XCUIElementTypeWindow></XCUIElementTypeApplication>`
	for _, match := range []bool{true, false} {
		calls := 0
		d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
			calls++
			switch r.URL.Path {
			case "/session/session-1/source":
				_ = json.NewEncoder(w).Encode(map[string]string{"value": raw})
			case "/session/session-1/elements":
				var query map[string]string
				if json.NewDecoder(r.Body).Decode(&query) != nil || query["using"] != "class chain" || !strings.Contains(query["value"], "hittable == 1 AND selected == 0 AND label == '我的'") {
					t.Fatal("wrong native tab query", query)
				}
				if match {
					sendWDA(w, 200, `{"value":[{"ELEMENT":"tab-1"}]}`)
				} else {
					sendWDA(w, 200, `{"value":[]}`)
				}
			default:
				t.Fatalf("unexpected WDA call %s", r.URL.Path)
			}
		})
		session := Session{ID: "session-1", appID: "com.example.target", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
		tabs, err := session.LiveNavigationTabs(t.Context())
		if err != nil || (len(tabs) == 1) != match || calls != 2 {
			t.Fatal(tabs, err, calls)
		}
	}
}

func TestLiveNavigationIOSTabReferenceAndItsOwnLabelAreNotArrival(t *testing.T) {
	const raw = `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="com.example.target" visible="true"><XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true"><XCUIElementTypeTabBar type="XCUIElementTypeTabBar" enabled="true" visible="true"><XCUIElementTypeButton type="XCUIElementTypeButton" visible="true" enabled="true" label="我的"/></XCUIElementTypeTabBar><XCUIElementTypeStaticText type="XCUIElementTypeStaticText" visible="true" label="我的"/></XCUIElementTypeWindow></XCUIElementTypeApplication>`
	d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/session/session-1/source":
			_ = json.NewEncoder(w).Encode(map[string]string{"value": raw})
		case "/session/session-1/elements":
			var query map[string]string
			if json.NewDecoder(r.Body).Decode(&query) != nil || !strings.Contains(query["value"], "selected == 0") {
				t.Fatal("unscoped element query", query)
			}
			if strings.Contains(query["value"], "StaticText") {
				if !strings.Contains(query["value"], "XCUIElementTypeButton[") || !strings.Contains(query["value"], "]/**/XCUIElementTypeStaticText[") {
					t.Fatal(query)
				}
				sendWDA(w, 200, `{"value":[{"ELEMENT":"tab-label"}]}`)
			} else {
				sendWDA(w, 200, `{"value":[{"ELEMENT":"tab"}]}`)
			}
		default:
			t.Fatal(r.URL.Path)
		}
	})
	session := Session{ID: "session-1", appID: "com.example.target", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
	refs, err := session.UnselectedTabReferences(t.Context())
	if err != nil || len(refs) != 2 || !refs["tab"] || !refs["tab-label"] || refs["title"] {
		t.Fatal(refs, err)
	}
}
