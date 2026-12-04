package ios

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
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

func TestNumberedFlutterNavigationAndSelectedTextProof(t *testing.T) {
	const app = "com.example.target"
	const selected = "<XCUIElementTypeOther type='XCUIElementTypeOther' visible='true' accessible='true' enabled='true' label='书架&#10;第 1 个标签，共 2 个' name='书架&#10;第 1 个标签，共 2 个'/>"
	const available = "<XCUIElementTypeStaticText type='XCUIElementTypeStaticText' visible='true' accessible='true' enabled='true' label='读书会&#10;第 2 个标签，共 2 个' name='读书会&#10;第 2 个标签，共 2 个' value='读书会&#10;第 2 个标签，共 2 个'/>"
	const window = "<XCUIElementTypeApplication type='XCUIElementTypeApplication' visible='true' bundleId='com.example.target'><XCUIElementTypeWindow type='XCUIElementTypeWindow' visible='true'>"
	const end = "</XCUIElementTypeWindow></XCUIElementTypeApplication>"
	wrap := func(contents string) string { return window + contents + end }
	for _, tc := range []struct {
		name, nodes    string
		navigate, read bool
	}{
		{"complete role group", selected + available, true, true},
		{"iOS 16 invisible Flutter semantics container", "<XCUIElementTypeOther type='XCUIElementTypeOther' enabled='true' accessible='false' visible='false'><XCUIElementTypeOther type='XCUIElementTypeOther' enabled='true' accessible='false' visible='true'/>" + selected + available + "</XCUIElementTypeOther>", true, true},
		{"invisible accessible surface", "<XCUIElementTypeOther type='XCUIElementTypeOther' enabled='true' accessible='true' visible='false'>" + selected + available + "</XCUIElementTypeOther>", false, false},
		{"ordinals in different groups", "<XCUIElementTypeOther type='XCUIElementTypeOther' visible='true'>" + selected + "</XCUIElementTypeOther>" + available, false, false},
		{"English ordinal", strings.ReplaceAll(selected, "第 1 个标签，共 2 个", "Tab 1 of 2") + strings.ReplaceAll(available, "第 2 个标签，共 2 个", "Tab 2 of 2"), true, true},
		{"single annotation", available, false, false},
		{"duplicate ordinal", selected + strings.ReplaceAll(available, "第 2", "第 1"), false, false},
		{"incomplete group", selected + strings.ReplaceAll(available, "共 2", "共 3"), false, false},
		{"no selected evidence", strings.ReplaceAll(selected, "XCUIElementTypeOther", "XCUIElementTypeStaticText") + available, false, false},
		{"ambiguous value", selected + strings.ReplaceAll(available, " value=", " hint="), false, false},
		{"foreign role", selected + strings.ReplaceAll(available, "XCUIElementTypeStaticText", "XCUIElementTypeButton"), false, false},
		{"input screen", selected + available + "<XCUIElementTypeSecureTextField type='XCUIElementTypeSecureTextField' visible='true'/>", false, false},
		{"unrelated visible control", selected + available + "<XCUIElementTypeButton type='XCUIElementTypeButton' visible='true' label='书架'/>", true, false},
		{"unsafe tab", selected + strings.ReplaceAll(available, "读书会", "付款"), false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tabs, current := readNavigationTabs(wrap(tc.nodes), app, "", "书架")
			loc, exists := tabs["读书会"]
			if exists != tc.navigate || len(tabs) > 1 || (current.Value != "") != tc.read || current.Value != "" && !strings.Contains(current.Value, "//XCUIElementTypeOther[") {
				t.Fatalf("tabs=%v current=%v", tabs, current)
			}
			if exists && (loc.Using != "xpath" || !strings.Contains(loc.Value, "//XCUIElementTypeStaticText[") || !strings.Contains(loc.Value, "读书会\n") || !strings.Contains(loc.Value, "@value=@label")) {
				t.Fatalf("tab selector lost its visible role or ordinal: %+v", loc)
			}
			if _, proof := readNavigationTabs(wrap(tc.nodes), app, "", "读书会"); proof.Value != "" {
				t.Fatalf("an offered tab cannot prove arrival: %+v", proof)
			}
		})
	}
}

func TestOnlyCompilerExactTextXPathPermitsFlutterTabRead(t *testing.T) {
	const exact = "//*[@label='书架' or @name='书架' or @value='书架']"
	const other = "//*[@label='分类' or @name='分类' or @value='分类']"
	for _, tc := range []struct{ using, path, label string }{
		{"xpath", exact, "书架"}, {"xpath", exact + "[count(" + exact + ")=1]", "书架"},
		{"xpath", exact + "[count(" + other + ")=1]", ""}, {"xpath", exact + "[@visible='true']", ""},
		{"xpath", "//*[@label='书架']", ""}, {"id", "书架", ""}, {"accessibility id", "书架", ""},
	} {
		if got, _ := compiledTabProof(protocol.Locator{Using: tc.using, Value: tc.path}); got != tc.label {
			t.Errorf("%s %q: got %q", tc.using, tc.path, got)
		}
	}
}

func TestFlutterProofPreservesSignedPageExclusion(t *testing.T) {
	const positive = "//*[@visible='true' and (@label='书架' or @name='书架' or @value='书架')]"
	for _, guard := range []string{
		"[not(//*[@visible='true' and (@label='登录' or @name='登录' or @value='登录')])]",
		"[not(//*[@visible='true' and contains(@label,'新闻标题？')])]",
	} {
		label, got := compiledTabProof(protocol.Locator{Using: "xpath", Value: positive + guard})
		if label != "书架" || got != guard {
			t.Errorf("lost signed exclusion %q or target %q", got, label)
		}
	}
	if label, _ := compiledTabProof(protocol.Locator{Using: "xpath", Value: positive + " | //*"}); label != "" {
		t.Fatal("rewrote an authored XPath expression")
	}
}
