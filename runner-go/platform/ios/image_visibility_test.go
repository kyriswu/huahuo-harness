package ios

import (
	"encoding/json"
	"image"
	"net/http"
	"strings"
	"testing"
)

const testAppTree = "<XCUIElementTypeApplication type='XCUIElementTypeApplication' bundleId='com.example.target' x='0' y='0' width='160' height='320' visible='true'>%s</XCUIElementTypeApplication>"
const testImageWindow = "<XCUIElementTypeWindow type='XCUIElementTypeWindow' visible='true' x='0' y='0' width='160' height='320'>%s</XCUIElementTypeWindow>"
const testImageNode = "<XCUIElementTypeImage type='XCUIElementTypeImage' accessible='true' visible='false' x='20' y='30' width='80' height='90'/>"

func TestCorroboratedImageWindow(t *testing.T) {
	window := func(content string) string { return strings.Replace(testImageWindow, "%s", content, 1) }
	app := func(content string) string { return strings.Replace(testAppTree, "%s", content, 1) }
	area := image.Rect(20, 30, 100, 120)
	bg := "<XCUIElementTypeOther type='XCUIElementTypeOther' accessible='false' visible='true' x='0' y='0' width='160' height='320'/>"
	group := "<XCUIElementTypeOther type='XCUIElementTypeOther' enabled='true' accessible='false' visible='false'>" + testImageNode + "</XCUIElementTypeOther>"
	for _, tc := range []struct {
		name, source string
		want         bool
	}{
		{"native hit in visible window", app(window(bg + group)), true},
		{"button", app(window(strings.ReplaceAll(testImageNode, "XCUIElementTypeImage", "XCUIElementTypeButton"))), true},
		{"text", app(window(strings.ReplaceAll(testImageNode, "XCUIElementTypeImage", "XCUIElementTypeStaticText"))), true},
		{"input", app(window(strings.ReplaceAll(testImageNode, "XCUIElementTypeImage", "XCUIElementTypeTextField"))), true},
		{"list cell", app(window(strings.ReplaceAll(testImageNode, "XCUIElementTypeImage", "XCUIElementTypeCell"))), true},
		{"fully covered after target", app(window(group + bg)), false},
		{"labelled cover in separate branch", app(window(strings.Replace(bg, "accessible='false'", "label='cover' accessible='true'", 1) + group)), false},
		{"ambiguous overlap", app(window(testImageNode + testImageNode)), false},
		{"co-located image in hidden window", app(window(testImageNode) + strings.Replace(window(testImageNode), "visible='true'", "visible='false'", 1)), false},
		{"wrong app", strings.Replace(app(window(testImageNode)), "com.example.target", "com.other", 1), false},
		{"unknown app", strings.Replace(app(window(testImageNode)), "bundleId='com.example.target'", "", 1), false},
		{"hidden ancestor control", app(window(strings.Replace(group, "accessible='false'", "accessible='true'", 1))), false},
		{"hidden window", app(strings.Replace(window(testImageNode), "visible='true'", "visible='false'", 1)), false},
		{"second visible window", app(window(testImageNode) + window("")), false},
		{"outside scroll viewport", app(window("<XCUIElementTypeScrollView type='XCUIElementTypeScrollView' visible='true' x='0' y='180' width='160' height='100'>" + testImageNode + "</XCUIElementTypeScrollView>")), false},
		{"system sheet", app(window(testImageNode + "<XCUIElementTypeSheet type='XCUIElementTypeSheet' visible='true'/>")), false},
		{"inaccessible", app(window(strings.Replace(testImageNode, "accessible='true'", "accessible='false'", 1))), false},
		{"invalid XML", app(window(testImageNode)) + "<extra/>", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := unobstructedElementWindow(tc.source, "com.example.target", "", func() string {
				for _, kind := range []string{"XCUIElementTypeButton", "XCUIElementTypeStaticText", "XCUIElementTypeTextField", "XCUIElementTypeCell"} {
					if tc.name == map[string]string{"XCUIElementTypeButton": "button", "XCUIElementTypeStaticText": "text", "XCUIElementTypeTextField": "input", "XCUIElementTypeCell": "list cell"}[kind] {
						return kind
					}
				}
				return "XCUIElementTypeImage"
			}(), area); (!got.Empty()) != tc.want {
				t.Fatalf("viewport %v", got)
			}
		})
	}
}

func TestImageVisibilityRequiresSameNativeHitAcrossReads(t *testing.T) {
	for _, tc := range []struct {
		name string
		hits []string
		want bool
	}{
		{"same identity", []string{"target", "target"}, true},
		{"only sibling is hittable", []string{"sibling"}, false},
		{"target covered", []string{""}, false},
		{"stale after scene read", []string{"target", "sibling"}, false},
		{"moved after scene read", []string{"target", "target"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls, rectangles := 0, 0
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/session/unit/elements":
					var query map[string]string
					if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&query) != nil || query["using"] != "predicate string" || !strings.Contains(query["value"], "hittable == 1") || !strings.Contains(query["value"], "accessible == 1") {
						t.Fatal("unexpected query", query)
					}
					id := tc.hits[calls]
					calls++
					var hits = []map[string]string{}
					if id != "" {
						hits = append(hits, map[string]string{"ELEMENT": id})
					}
					json.NewEncoder(w).Encode(map[string]any{"value": hits})
				case "/session/unit/element/target/name":
					sendWDA(w, 200, `{"value":"XCUIElementTypeImage"}`)
				case "/session/unit/element/target/rect":
					rectangles++
					if rectangles == 2 && tc.name == "moved after scene read" {
						sendWDA(w, 200, `{"value":{"x":20,"y":400,"width":80,"height":90}}`)
						return
					}
					sendWDA(w, 200, `{"value":{"x":20,"y":30,"width":80,"height":90}}`)
				case "/session/unit/source":
					tree := strings.Replace(testAppTree, "%s", strings.Replace(testImageWindow, "%s", testImageNode, 1), 1)
					json.NewEncoder(w).Encode(map[string]string{"value": tree})
				default:
					t.Fatal("unexpected WDA request", r.Method, r.URL.Path)
				}
			})
			s := Session{ID: "unit", appID: "com.example.target", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
			hit, rect, view, err := s.ElementVisibility(t.Context(), "target")
			if err != nil || (hit && rect.Overlaps(view)) != tc.want || calls != len(tc.hits) {
				t.Fatal(hit, rect, view, calls, err)
			}
		})
	}
}
