package ios

import (
	"image"
	"image/color"
	"net/http"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestGoalSourceRequiresTargetAndOmitsSecureFields(t *testing.T) {
	raw := `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42"><XCUIElementTypeWindow type="XCUIElementTypeWindow"><XCUIElementTypeButton type="XCUIElementTypeButton" label="返回" enabled="true" visible="true" x="1" y="2" width="10" height="12"/><XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" label="password" enabled="true" visible="true" x="1" y="30" width="10" height="12"/></XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`
	if _, err := goalControls(raw, "another.app"); err == nil {
		t.Fatal("foreign window")
	}
	items, err := goalControls(raw, "app.test")
	if err != nil || len(items) != 1 || items[0].Label != "返回" || !items[0].Tap {
		t.Fatal(items, err)
	}
}

func TestGoalIconHintOnSibling(t *testing.T) {
	const raw = `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42">
	<XCUIElementTypeOther type="XCUIElementTypeOther" enabled="true" visible="false" accessible="false" x="0" y="0" width="414" height="896">
	<XCUIElementTypeOther type="XCUIElementTypeOther" enabled="true" visible="true" accessible="false" label="旋转" x="40" y="320" width="44" height="44"/>
	<XCUIElementTypeButton type="XCUIElementTypeButton" enabled="true" visible="true" accessible="true" x="40" y="320" width="44" height="44"/>
	</XCUIElementTypeOther></XCUIElementTypeApplication>`
	items, err := goalControls(raw, "app.test")
	if err != nil || len(items) != 1 || !items[0].IconHint || items[0].Tap || items[0].Label != "旋转" {
		t.Fatal(items, err)
	}
}

func TestGoalIconHintRequiresUniqueVisibleButton(t *testing.T) {
	const wrapper = `<XCUIElementTypeOther type="XCUIElementTypeOther" enabled="true" visible="true" accessible="false" label="对齐" x="80" y="240" width="46" height="46">`
	const button = `<XCUIElementTypeButton type="XCUIElementTypeButton" visible="true" enabled="true" accessible="true" x="80" y="240" width="46" height="46"/>`
	for _, tc := range []struct {
		child string
		valid bool
	}{
		{button, true}, {button + button, false}, {strings.Replace(button, "46", "22", 1), false},
		{strings.Replace(button, "visible=\"true\"", "visible=\"false\"", 1), false},
	} {
		raw := `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42">` + `<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" visible="false" enabled="true" accessible="true" x="40" y="240" width="290" height="46">` + wrapper + tc.child + `</XCUIElementTypeOther></XCUIElementTypeScrollView></XCUIElementTypeApplication>`
		items, err := goalControls(raw, "app.test")
		if tc.valid {
			if err != nil || len(items) != 1 || !items[0].IconHint || items[0].Tap || items[0].Label != "对齐" {
				t.Fatal(items, err)
			}
		} else {
			for _, item := range items {
				if item.Tap || item.Label != "未命名控件" || !item.IconHint {
					t.Fatal(items)
				}
			}
		}
	}
}

func TestGoalModalMarginExcludesActionsAndUnknownOverlays(t *testing.T) {
	layer := protocol.GoalControl{Kind: "StaticText", Label: "Close", Role: "dismiss", Bounds: [4]int{0, 0, 390, 840}}
	wrapper := protocol.GoalControl{Kind: "Other", Label: "继续？", Bounds: [4]int{0, 30, 390, 813}}
	content := []protocol.GoalControl{layer, wrapper,
		{Kind: "Button", Label: "保留", Bounds: [4]int{20, 430, 180, 480}},
		{Kind: "Button", Label: "移除", Bounds: [4]int{210, 430, 370, 480}}}
	if x, y, ok := dismissPoint(layer, content); !ok || x != 195 || y >= 280 {
		t.Fatal(x, y, ok)
	}
	for _, extra := range []protocol.GoalControl{wrapper, {Kind: "Button", Label: "其他", Bounds: [4]int{50, 190, 280, 270}}, {Kind: "input", Bounds: [4]int{20, 230, 350, 300}}} {
		if _, _, ok := dismissPoint(layer, append(content, extra)); ok {
			t.Fatal(extra)
		}
	}
}

func TestGoalInputPointAvoidsOverlappingButtons(t *testing.T) {
	field := protocol.GoalControl{Kind: "input", Hint: "网址", Bounds: [4]int{90, 529, 378, 553}}
	action := protocol.GoalControl{Kind: "Button", Bounds: [4]int{178, 529, 242, 553}}
	x, overlap, ok := inputPoint(field, []protocol.GoalControl{field, action})
	if !ok || !overlap || x+90 <= 250 || x+90 >= 378 {
		t.Fatal(x, overlap, ok)
	}
	action.Bounds = field.Bounds
	if _, _, ok := inputPoint(field, []protocol.GoalControl{field, action}); ok {
		t.Fatal("covered input")
	}
	if uniqueEmptyInput([]protocol.GoalControl{field, field}, field, true) {
		t.Fatal("duplicate input")
	}
}

func TestGoalNavigationUsesGesturesAndStructure(t *testing.T) {
	for _, label := range []string{"点击聊天或长按口述", "轻点会话，按住说话", "Tap Messages or hold to speak"} {
		items := navigationControls([]protocol.GoalControl{{Kind: "Button", Tap: true, Label: label}})
		if items[0].Role != "compound" || !items[0].Tap || strings.Contains(items[0].Label, "按") {
			t.Fatal(items)
		}
	}
	for _, label := range []string{"长按口述", "点击删除或长按说话", "点击消息或长按说话，发送"} {
		items := navigationControls([]protocol.GoalControl{{Kind: "Button", Tap: true, Label: label}})
		if items[0].Role != "" {
			t.Fatal(items)
		}
	}
}

func TestGoalDrawerIdentityDoesNotExposePersonalData(t *testing.T) {
	header := protocol.GoalControl{Kind: "StaticText", Label: "测试人员\n138****1234", Tap: true, Bounds: [4]int{20, 50, 200, 98}}
	dismiss := protocol.GoalControl{Kind: "StaticText", Label: "收起", Tap: true, Bounds: [4]int{0, 0, 400, 800}}
	items := navigationControls([]protocol.GoalControl{header, dismiss})
	if items[0].Role != "identity" || items[0].Label != "个人入口" {
		t.Fatal(items)
	}
	parts := []protocol.GoalControl{dismiss, {Kind: "Button", Label: "新入口", Tap: true, Bounds: [4]int{18, 40, 230, 120}},
		{Kind: "StaticText", Label: "测试人员", Bounds: [4]int{20, 50, 190, 70}},
		{Kind: "StaticText", Label: "138••••1234", Bounds: [4]int{20, 80, 190, 98}}}
	items = navigationControls(parts)
	if items[1].Role != "identity" || items[2].Label != "已隐藏" || items[3].Label != "已隐藏" {
		t.Fatal(items)
	}
	for _, group := range [][]protocol.GoalControl{{header, header, dismiss}, {header}} {
		if navigationControls(group)[0].Role != "" {
			t.Fatal(group)
		}
	}
}

func TestGoalInputHintsAreSeparateFromValues(t *testing.T) {
	raw := `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42">
	<XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true">
	<XCUIElementTypeTextField type="XCUIElementTypeTextField" label="标题" visible="true" enabled="true" x="1" y="2" width="100" height="30"/>
	<XCUIElementTypeTextView type="XCUIElementTypeTextView" value="填写内容" placeholderValue="填写内容" visible="true" enabled="true" x="1" y="40" width="100" height="60"/>
	<XCUIElementTypeTextField type="XCUIElementTypeTextField" label="名称" value="原有内容" visible="true" enabled="true" x="1" y="110" width="100" height="30"/>
	</XCUIElementTypeWindow>
	<XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true">
	<XCUIElementTypeButton type="XCUIElementTypeButton" label="听写" visible="true" enabled="true" x="1" y="150" width="100" height="30"/>
	</XCUIElementTypeWindow>
	</XCUIElementTypeApplication>`
	items, err := goalControls(raw, "app.test")
	if err != nil || len(items) != 3 || items[0].Label != "" || items[0].Hint != "标题" || items[1].Label != "" || items[1].Hint != "填写内容" || items[2].Label != "原有内容" {
		t.Fatal(items, err)
	}
}

func TestGoalTypeTargetsOnlyMatchingEmptyField(t *testing.T) {
	for _, tc := range []struct {
		name, value string
		want        bool
	}{
		{"empty", "null", true},
		{"placeholder", `"标题"`, true},
		{"existing", `"已有内容"`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writes := 0
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
				switch strings.TrimPrefix(r.URL.Path, "/session/unit") {
				case "/elements":
					sendWDA(w, 200, `{"value":[{"ELEMENT":"other"},{"ELEMENT":"target"}]}`)
				case "/element/other/rect":
					sendWDA(w, 200, `{"value":{"x":1,"y":40,"width":100,"height":40}}`)
				case "/element/target/rect":
					sendWDA(w, 200, `{"value":{"x":1,"y":2,"width":100,"height":30}}`)
				case "/alert/text":
					sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
				case "/element/target/attribute/value":
					sendWDA(w, 200, `{"value":`+tc.value+`}`)
				case "/element/target/attribute/placeholderValue":
					sendWDA(w, 200, `{"value":"标题"}`)
				case "/wda/activeAppInfo":
					sendWDA(w, 200, `{"value":{"bundleId":"app.test"}}`)
				case "/element/target/name":
					sendWDA(w, 200, `{"value":"XCUIElementTypeTextField"}`)
				case "/element/target/value":
					writes++
					sendWDA(w, 200, `{"value":null}`)
				default:
					t.Fatal("unexpected WDA request", r.URL.Path)
				}
			})
			s := Session{ID: "unit", appID: "app.test", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
			err := s.GoalType(t.Context(), protocol.GoalControl{Kind: "input", Hint: "标题", Bounds: [4]int{1, 2, 101, 32}}, "QA12345678-note")
			if (err == nil) != tc.want || (writes == 1) != tc.want {
				t.Fatal(writes, err)
			}
		})
	}
}

func TestGoalFlutterEditorUsesSiblingViewport(t *testing.T) {
	for _, tc := range []struct{ text, want string }{
		{"把想法写下来……", ""},
		{"已有文字……", "已有文字……"},
		{"QA12345678-body", "QA12345678-body"},
	} {
		raw := `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42">
		<XCUIElementTypeWindow type="XCUIElementTypeWindow" visible="true">
		<XCUIElementTypeOther type="XCUIElementTypeOther" visible="true" accessible="true" enabled="true" x="20" y="151" width="374" height="345" label="正文"/>
		<XCUIElementTypeOther type="XCUIElementTypeOther" visible="true" accessible="false">
		<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" visible="false" enabled="true" accessible="false" x="20" y="151" width="374" height="345"/>
		<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" visible="true" enabled="true" accessible="true" x="20" y="151" width="374" height="24" label="` + tc.text + `"/>
		</XCUIElementTypeOther></XCUIElementTypeWindow></XCUIElementTypeApplication>`
		items, err := goalControls(raw, "app.test")
		if err != nil || items[0].Kind != "custom" || items[0].Hint != "正文" || items[0].Label != tc.want {
			t.Fatal(items, err)
		}
	}
}

func TestGoalShapeIsOnlyABoundedMask(t *testing.T) {
	img := image.NewGray(image.Rect(0, 0, 48, 48))
	for y := 12; y < 36; y++ {
		for x := 20; x < 28; x++ {
			img.SetGray(x, y, color.Gray{Y: 255})
		}
	}
	mask := glyphMask(img)
	if len(mask) != 144 || strings.Count(mask, "#") != 12 || strings.Trim(mask, ".#") != "" {
		t.Fatal("unexpected mask")
	}
}
