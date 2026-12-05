package android

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"strings"
	"testing"
)

func TestLauncherAndScreenshotStayWithinVerifiedAndroidApp(t *testing.T) {
	ctx := context.Background()
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 4, 6))); err != nil {
		t.Fatal(err)
	}
	f := fixture{serial: testSerial, foreground: activities}
	resolved := appID + "/.MainActivity"
	launches := 0
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "-t 41 shell cmd package resolve-activity --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER " + appID:
			return []byte("priority=0\n" + resolved + "\n"), nil
		case "-t 41 shell am start -W -n " + appID + "/.MainActivity":
			launches++
			return []byte("Status: ok\n"), nil
		case "-t 41 exec-out screencap -p":
			return encoded.Bytes(), nil
		}
		return f.run(ctx, limit, binary, args...)
	}})
	session, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	if err := session.Launch(ctx, appID); err != nil || launches != 1 {
		t.Fatalf("launch returned %v, command count %d", err, launches)
	}
	resolved = "com.example.other/.Launcher"
	if err := session.Launch(ctx, appID); err == nil || launches != 1 {
		t.Fatalf("unexpected foreign launch result %v, command count %d", err, launches)
	}
	if image, err := session.Screenshot(ctx, appID); err != nil || !bytes.Equal(image, encoded.Bytes()) {
		t.Fatalf("screenshot error %v", err)
	}
	f.foreground = strings.ReplaceAll(activities, appID, "com.example.other")
	if image, err := session.Screenshot(ctx, appID); !errors.Is(err, ErrForeground) || image != nil {
		t.Fatalf("foreign screenshot result: %v", err)
	}
}

func TestExactAndroidLoginFallbackRequiresRealFieldAndUniqueLandmarks(t *testing.T) {
	nodes := []Node{
		{PackageName: appID, Text: "验证码登录", Visible: true, Parent: 1, Bounds: Bounds{0, 0, 60, 40}},
		{PackageName: appID, Text: "+86", Visible: true, Parent: 1, Bounds: Bounds{0, 60, 60, 110}},
		{PackageName: appID, ClassName: "android.widget.EditText", Visible: true, Parent: 1, Bounds: Bounds{61, 60, 210, 110}},
	}
	locator := Locator{Using: "-android uiautomator", Value: `new UiSelector().text("请输入手机号");new UiSelector().description("请输入手机号")`}
	if matches, err := Match(nodes, appID, locator); err != nil || len(matches) != 1 || matches[0] != nodes[2] {
		t.Fatalf("did not identify the actual Flutter input: matches=%v err=%v", matches, err)
	}
	if matches, err := Match(append(nodes, nodes[1]), appID, locator); err != nil || len(matches) != 0 {
		t.Fatalf("accepted ambiguous landmarks: matches=%v err=%v", matches, err)
	}
}

func TestAnonymousDocumentContainersCannotProveContentAbsent(t *testing.T) {
	const app = "com.example.reader"
	root := Node{PackageName: app, ClassName: "android.widget.FrameLayout", Visible: true}
	content := root
	content.ResourceID = "android:id/content"
	nodes := []Node{root, content, {PackageName: "com.android.systemui", Text: "Time", Visible: true}}
	web := Node{PackageName: app, ClassName: "android.webkit.WebView", ResourceID: app + ":id/doc", Visible: true}
	nodes = append(nodes, web)
	selector := `//*[@text='正文' or @content-desc='正文']`
	for _, l := range []Locator{
		{Using: "accessibility id", Value: "正文"},
		{Using: "id", Value: "heading"},
		{Using: "xpath", Value: selector + "[count(" + selector + ")=1]"},
		{Using: "xpath", Value: `(//android.widget.EditText)[1][@focused="true"]`},
	} {
		if _, err := Match(nodes, app, l); !errors.Is(err, ErrUI) {
			t.Errorf("%+v treated a container-only read as a negative result: %v", l, err)
		}
	}
	structural, err := Match(nodes, app, Locator{Using: "id", Value: "android:id/content"})
	if err != nil || len(structural) != 1 {
		t.Fatalf("directly observed container lost: %v %v", structural, err)
	}
	nodes = append(nodes, Node{PackageName: app, ClassName: "android.widget.TextView", Text: "目录", Visible: true})
	missing, err := Match(nodes, app, Locator{Using: "accessibility id", Value: "正文"})
	if err != nil || len(missing) != 0 {
		t.Fatalf("readable page should support a negative result: %v %v", missing, err)
	}
}

func TestIndexedFocusUsesFreshAndroidHierarchyWithoutUiAutomator2(t *testing.T) {
	f := fixture{serial: testSerial, foreground: activities}
	driver := f.driver()
	const input = `<node class="android.widget.EditText" package="%s" resource-id="%s" focused="%t" displayed="%t" bounds="[10,20][110,50]"/>`
	var xml string
	driver.options.Run = func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if strings.Join(args, " ") == "-t 41 exec-out uiautomator dump --compressed /dev/stdout" {
			return []byte(xml), nil
		}
		return f.run(ctx, limit, binary, args...)
	}
	ctx := context.Background()
	session, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	const codeField = appID + ":id/code"
	for _, test := range []struct {
		name     string
		nodes    string
		quote    string
		verified bool
	}{
		{"phone field still focused", fmt.Sprintf(input, appID, "phone", true, true) + fmt.Sprintf(input, appID, codeField, false, true), "\"", false},
		{"code field gained focus", fmt.Sprintf(input, appID, "phone", false, true) + fmt.Sprintf(input, appID, codeField, true, true), "'", true},
		{"focus moved away again", fmt.Sprintf(input, appID, "phone", true, true) + fmt.Sprintf(input, appID, codeField, false, true), "\"", false},
		{"hidden code field", fmt.Sprintf(input, appID, "phone", false, true) + fmt.Sprintf(input, appID, codeField, true, false), "\"", false},
		{"foreign field occupies second position", fmt.Sprintf(input, appID, "phone", false, true) +
			fmt.Sprintf(input, "com.android.systemui", "foreign", true, true) + fmt.Sprintf(input, appID, codeField, true, true), "\"", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			xml = "<hierarchy>" + test.nodes + "</hierarchy>"
			selector := Locator{Using: "xpath", Value: "(//android.widget.EditText)[2][@focused=" + test.quote + "true" + test.quote + "]"}
			matches, err := session.FindAll(ctx, appID, selector)
			want := 0
			if test.verified {
				want = 1
			}
			if err != nil || len(matches) != want {
				t.Fatalf("focus proof: %v, error %v, expected match %v", matches, err, test.verified)
			}
			if test.verified && matches[0].ResourceID != codeField {
				t.Fatalf("wrong focused field: %s", matches[0].ResourceID)
			}
		})
	}
	xml = "<hierarchy>" + fmt.Sprintf(input, "com.android.systemui", "foreign", true, true) + "</hierarchy>"
	selector := Locator{Using: "xpath", Value: `(//android.widget.EditText)[2][@focused="true"]`}
	if _, err := session.FindAll(ctx, appID, selector); !errors.Is(err, ErrUI) {
		t.Fatalf("missing app hierarchy should return ErrUI, got %v", err)
	}
	if !NeedsExtendedUI(Locator{Using: "xpath", Value: `(//android.widget.EditText)[2][@focused="false"]`}) {
		t.Fatal("a different XPath should still use the UiAutomator2 interpreter")
	}
}

func TestForegroundUsesGlobalActivityWhenColorOSIncludesLauncherTask(t *testing.T) {
	raw := "    topResumedActivity=ActivityRecord{95799484 u0 com.android.settings/.SubSettings t13425}\n" +
		"      topResumedActivity=ActivityRecord{241007007 u0 com.android.launcher/.Launcher t13098}\n"
	if got := readForeground([]byte(raw)); got != "" {
		t.Fatalf("ambiguous roots unexpectedly picked %q", got)
	}
	raw += "  ResumedActivity: ActivityRecord{95799484 u0 com.android.settings/.SubSettings t13425}\n"
	if got := readForeground([]byte(raw)); got != "com.android.settings" {
		t.Fatalf("foreground = %q", got)
	}
}

func TestPlannerExactTextRequiresOneVisibleMatchInTheTargetApp(t *testing.T) {
	selector := `//*[@text='筛选完成' or @content-desc='筛选完成']`
	target := Locator{Using: "xpath", Value: selector + "[count(" + selector + ")=1]"}
	node := Node{PackageName: appID, Description: "筛选完成", Visible: true}
	other := Node{PackageName: appID, Text: "其他状态", Visible: true}
	hidden := Node{PackageName: appID, Text: "筛选完成"}
	foreign := Node{PackageName: "com.example.other", Text: "筛选完成", Visible: true}
	for _, test := range []struct {
		name  string
		nodes []Node
		want  int
	}{
		{"one visible label", []Node{node, other}, 1},
		{"duplicate in the app", []Node{node, node}, 0},
		{"duplicate elsewhere", []Node{node, foreign}, 0},
		{"hidden match", []Node{other, hidden}, 0},
		{"only a foreign match", []Node{other, foreign}, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			matches, err := Match(test.nodes, appID, target)
			if err != nil || len(matches) != test.want {
				t.Fatalf("matches=%v error=%v want=%d", matches, err, test.want)
			}
		})
	}
	if NeedsExtendedUI(target) || !NeedsExtendedUI(Locator{Using: "xpath", Value: target.Value + "[1]"}) {
		t.Fatal("planner selector was not recognized exactly")
	}
}

func TestRawPageMarkerExposesMatchesHiddenByUniquenessGuard(t *testing.T) {
	const app, label = "com.example.fixture", "Saved documents"
	const raw = "//*[@text='Saved documents' or @content-desc='Saved documents']"
	nodes := []Node{{PackageName: app, Visible: true, Text: label}, {PackageName: app, Visible: true, Description: label}}
	for selector, want := range map[string]int{raw: 2, raw + "[count(" + raw + ")=1]": 0} {
		loc := Locator{Using: "xpath", Value: selector}
		got, err := Match(nodes, app, loc)
		if err != nil || len(got) != want || NeedsExtendedUI(loc) {
			t.Fatalf("got %d matches, want %d, err=%v", len(got), want, err)
		}
	}
}
