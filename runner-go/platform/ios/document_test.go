package ios

import (
	"context"
	"encoding/json"
	"image"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

const docXML = `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="test.app" processId="123" visible="true" x="0" y="0" width="414" height="896">
<XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true" x="0" y="0" width="414" height="896">
<XCUIElementTypeNavigationBar type="XCUIElementTypeNavigationBar" name="阅读协议" visible="true" x="0" y="44" width="414" height="44"/>
<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" visible="true" x="10" y="100" width="390" height="760">
<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="开头" visible="true" x="18" y="120" width="270" height="20"/>
</XCUIElementTypeScrollView></XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`

func TestWDAOnlyDragsVerifiedPublicPortraitDocumentInElementPoints(t *testing.T) {
	layout, owner := docXML, "test.app"
	rotation := "{\"x\":0,\"y\":0,\"z\":0}"
	screen := `{"screenSize":{"width":414,"height":896},"scale":2,"displayId":1}`
	locked := false
	gesture := map[string]float64{}
	drags := 0
	d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		var value any
		switch r.URL.Path {
		case "/session/fixture/wda/activeAppInfo":
			value = map[string]any{"bundleId": owner}
		case "/session/fixture/rotation":
			value = json.RawMessage(rotation)
		case "/session/fixture/wda/screens":
			value = json.RawMessage(`[{"displayId":1,"isMain":true}]`)
		case "/session/fixture/wda/screen":
			value = json.RawMessage(screen)
		case "/session/fixture/window/rect":
			value = map[string]int{"x": 0, "y": 0, "width": 414, "height": 896}
		case "/session/fixture/source":
			value = layout
		case "/session/fixture/elements":
			value = []map[string]string{{"element-6066-11e4-a52e-4f735466cecf": "scroll"}}
		case "/session/fixture/element/scroll/rect":
			value = map[string]int{"x": 10, "y": 100, "width": 390, "height": 760}
		case "/session/fixture/wda/locked":
			value = locked
		case "/session/fixture/alert/text":
			sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
			return
		case "/session/fixture/wda/element/scroll/dragfromtoforduration":
			drags++
			if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&gesture) != nil {
				t.Fatal("invalid gesture")
			}
		default:
			t.Fatalf("unexpected WDA route %s", r.URL.Path)
		}
		encoded, _ := json.Marshal(map[string]any{"value": value})
		sendWDA(w, 200, string(encoded))
	})
	scroller := DocumentScroller{Session: &Session{client: &http.Client{Transport: d.transport}, ID: "fixture", appID: "test.app", base: fixtureWDA}}
	ctx := context.Background()
	view := func() (DocumentFrame, error) { return scroller.Viewport(ctx, "开头", "末尾") }
	first, err := view()
	if err != nil || first.Area != image.Rect(20, 200, 800, 1720) || first.ScreenSize != image.Pt(828, 1792) || !first.AtStart || first.AtEnd {
		t.Fatalf("frame %+v %v", first, err)
	}
	if err := scroller.Scroll(ctx, first.Area, true); err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{"fromX": 195, "toX": 195, "fromY": 570, "toY": 190, "duration": 0}
	if !reflect.DeepEqual(want, gesture) {
		t.Fatalf("drag from element-local points = %v", gesture)
	}
	if _, err = view(); err != nil {
		t.Fatal(err)
	}
	layout = strings.Replace(docXML, "开头", "末尾", 1)
	if err := scroller.Scroll(ctx, first.Area, true); err == nil {
		t.Fatal("gestured after human moved page")
	}
	last, err := view()
	if err != nil || !last.AtEnd || first.Identity != last.Identity {
		t.Fatal("last point not verified", err)
	}
	if err := scroller.Scroll(ctx, last.Area, false); err != nil || gesture["fromY"] != 190 || gesture["toY"] != 570 {
		t.Fatal("restore direction", gesture, err)
	}
	if _, err = view(); err != nil {
		t.Fatal(err)
	}
	locked = true
	if err := scroller.Scroll(ctx, last.Area, true); err == nil || drags != 2 {
		t.Fatal("gestured on lock screen")
	}
	locked = false
	for _, change := range [][2]string{{"test.app", "foreign.app"}, {"StaticText", "SecureTextField"}, {"StaticText", "WebView"}, {`processId="123"`, `processId="0"`}, {`x="10" y="100"`, `x="10" y="45"`}} {
		layout = strings.ReplaceAll(docXML, change[0], change[1])
		if _, err = view(); err == nil {
			t.Errorf("trusted unsafe document %v", change)
		}
	}
	layout = docXML
	rotation = `{"x":0,"y":0,"z":180}`
	if _, err = view(); err == nil {
		t.Fatal("accepted upside-down portrait")
	}
	rotation = `{"x":0,"y":0,"z":0}`
	screen = `{"scale":2}`
	if _, err = view(); err == nil {
		t.Fatal("used estimated dimensions for an old WDA")
	}
}
