package android

import (
	"context"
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

func TestNumberedFlutterTabsRequireWholeGroupAndSelectedDestination(t *testing.T) {
	const app = "com.example.library"
	const start = `<hierarchy><node class="android.view.ViewGroup" package="com.example.library" enabled="true" bounds="[0,0][100,100]">`
	const selected = `<node class="android.view.View" package="com.example.library" content-desc="图书馆&#10;第 1 个标签，共 2 个" enabled="true" selected="true" bounds="[0,10][45,20]"/>`
	const other = `<node class="android.view.View" package="com.example.library" content-desc="Q&amp;A&#10;第 2 个标签，共 2 个" enabled="true" clickable="true" selected="false" bounds="[45,10][90,20]"/>`
	const end = `</node></hierarchy>`
	tree := start + selected + other + end
	t.Run("selected and unselected markers share a frame", func(t *testing.T) {
		f := fixture{serial: testSerial, foreground: activities}
		driver := f.driver()
		dumps := 0
		driver.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
			if strings.Join(args, " ") == "-t 41 exec-out uiautomator dump --compressed /dev/stdout" {
				dumps++
				return []byte(strings.ReplaceAll(tree, app, appID)), nil
			}
			return f.run(ctx, limit, exe, args...)
		}
		session, err := driver.Bind(t.Context(), service, AndroidHardwareHash(testSerial))
		if err != nil {
			t.Fatal(err)
		}
		frame, err := session.StateMarkerFrame(t.Context(), appID, []Locator{
			{"-android uiautomator", `new UiSelector().text("图书馆");new UiSelector().description("图书馆")`},
			{"-android uiautomator", `new UiSelector().text("Q&A");new UiSelector().description("Q&A")`},
		})
		if err != nil || len(frame) != 2 || len(frame[0]) != 1 || !frame[0][0].Visible || len(frame[1]) != 0 || dumps != 1 {
			t.Fatalf("selected and unselected markers in %d frame(s): %+v, err=%v", dumps, frame, err)
		}
	})
	for _, tc := range []struct {
		name, raw string
		want      bool
	}{
		{"complete", tree, true},
		{"english", strings.ReplaceAll(strings.ReplaceAll(tree, "第 1 个标签，共 2 个", "Tab 1 of 2"), "第 2 个标签，共 2 个", "Tab 2 of 2"), true},
		{"missing role", strings.Replace(tree, `selected="true"`, "", 1), false},
		{"partial", strings.Replace(tree, selected, "", 1), false},
		{"ambiguous index", strings.Replace(tree, "第 2 个标签", "第 1 个标签", 1), false},
		{"different parents", strings.Replace(tree, other, `<node class="android.view.ViewGroup" package="com.example.library" enabled="true" bounds="[45,0][100,100]">`+other+`</node>`, 1), false},
		{"covered", strings.Replace(tree, end, `<node class="android.widget.Button" package="com.example.library" enabled="true" bounds="[45,10][90,20]"/>`+end, 1), false},
		{"unsafe action", strings.Replace(tree, "Q&amp;A", "确认支付", 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			nodes, err := parseHierarchy([]byte(tc.raw))
			if err != nil {
				t.Fatal(err)
			}
			tabs := NativeNavigationTabs(nodes, app)
			if _, found := tabs["Q&A"]; found != tc.want {
				t.Fatal(tabs)
			}
			if !tc.want {
				return
			}
			matches, err := Match(nodes, app, Locator{NativeTabLocator, "Q&A"})
			if err != nil || len(matches) != 1 || matches[0] != tabs["Q&A"] || len(ExcludeUnselectedTabs(nodes, app, matches)) != 0 {
				t.Fatal(matches, err)
			}
			for _, label := range []string{"图书馆", "Q&A"} {
				loc := Locator{"-android uiautomator", `new UiSelector().text("` + label + `");new UiSelector().description("` + label + `")`}
				if got := SelectedFlutterTabCaption(nodes, app, loc); (got == label) != (label == "图书馆") {
					t.Fatal(label, got)
				}
			}
			// A heading or other exact copy belongs to the original locator.
			withHeading := append(append([]Node{}, nodes...), Node{Visible: true, PackageName: app, Text: "图书馆"})
			if SelectedFlutterTabCaption(withHeading, app, Locator{"-android uiautomator", `new UiSelector().text("图书馆");new UiSelector().description("图书馆")`}) != "" {
				t.Fatal("replaced an exact target")
			}
		})
	}
}
