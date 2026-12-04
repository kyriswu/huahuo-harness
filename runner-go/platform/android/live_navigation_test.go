package android

import (
	"strings"
	"testing"
)

func TestLiveNavigationAndroidTabs(t *testing.T) {
	const app = "com.example.target"
	const button = `<node class="android.widget.TextView" package="com.example.target" content-desc="我的" enabled="true" clickable="true" selected="false" bounds="[0,10][45,20]"/>`
	const bar = `<node class="android.widget.TabWidget" package="com.example.target" enabled="true" bounds="[0,0][100,30]">` + button + `</node>`
	const tree = `<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.example.target" bounds="[0,0][100,100]">` + bar + `</node></hierarchy>`
	for _, tc := range []struct {
		name, raw string
		want      bool
	}{
		{"native", tree, true},
		{"same-name text outside tab", strings.Replace(tree, bar, bar+strings.Replace(button, "[0,10][45,20]", "[0,40][45,60]", 1), 1), true},
		{"overlapping button", strings.Replace(tree, bar, bar+button, 1), false},
		{"not native tab", strings.Replace(tree, "android.widget.TabWidget", "android.widget.LinearLayout", 1), false},
		{"no selection evidence", strings.Replace(tree, `selected="false"`, "", 1), false},
		{"selected", strings.Replace(tree, `selected="false"`, `selected="true"`, 1), false},
		{"disabled", strings.Replace(tree, `enabled="true" clickable`, `enabled="false" clickable`, 1), false},
		{"disabled bar", strings.Replace(tree, `enabled="true" bounds`, `enabled="false" bounds`, 1), false},
		{"not a control", strings.Replace(tree, `clickable="true"`, `clickable="false"`, 1), false},
		{"duplicate", strings.Replace(tree, button, button+button, 1), false},
		{"content", strings.ReplaceAll(tree, "我的", "我的录音 12345"), false},
		{"unsafe", strings.ReplaceAll(tree, "我的", "我的付款"), false},
		{"foreign node", strings.Replace(tree, app, "com.example.foreign", 1), false},
		{"form", strings.Replace(tree, bar, bar+strings.Replace(button, "android.widget.TextView", "android.widget.EditText", 1), 1), false},
		{"web", strings.Replace(tree, bar, bar+strings.Replace(button, "android.widget.TextView", "android.webkit.WebView", 1), 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			nodes, err := parseHierarchy([]byte(tc.raw))
			if err != nil {
				t.Fatal(err)
			}
			tabs := NativeNavigationTabs(nodes, app)
			matches, err := Match(nodes, app, Locator{NativeTabLocator, "我的"})
			if err != nil || (len(tabs) == 1) != tc.want || len(matches) != len(tabs) || len(matches) > 0 && matches[0] != tabs["我的"] {
				t.Fatalf("discovered=%+v matched=%+v err=%v", tabs, matches, err)
			}
		})
	}
}

func TestLiveNavigationAndroidDestinationExcludesOnlySameNativeControl(t *testing.T) {
	const app = "com.example.target"
	const tree = `<hierarchy><node class="android.widget.FrameLayout" package="com.example.target" bounds="[0,0][100,100]">
<node class="android.widget.TabWidget" package="com.example.target" enabled="true" bounds="[0,0][100,30]">
<node class="android.widget.LinearLayout" package="com.example.target" content-desc="我的" enabled="true" clickable="true" selected="false" bounds="[0,10][45,20]">
<node class="android.widget.TextView" package="com.example.target" text="我的" bounds="[0,10][45,20]"/></node></node>
<node class="android.widget.TextView" package="com.example.target" text="我的" resource-id="com.example.target:id/title" bounds="[0,40][45,60]"/></node></hierarchy>`
	nodes, err := parseHierarchy([]byte(tree))
	if err != nil {
		t.Fatal(err)
	}
	match, err := Match(nodes, app, Locator{"-android uiautomator", `new UiSelector().text("我的");new UiSelector().description("我的")`})
	if err != nil || len(match) != 3 {
		t.Fatal(match, err)
	}
	content := ExcludeUnselectedTabs(nodes, app, match)
	if len(content) != 1 || content[0].ResourceID != app+":id/title" {
		t.Fatal(content)
	}
	if remaining := ExcludeUnselectedTabs(nodes, app, match[:2]); len(remaining) != 0 {
		t.Fatal(remaining)
	}
}
