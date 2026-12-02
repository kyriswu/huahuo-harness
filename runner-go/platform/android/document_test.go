package android

import (
	"context"
	"errors"
	"image"
	"strings"
	"testing"
)

const documentTree = `<hierarchy><node class="android.widget.FrameLayout" package="APP" bounds="[0,0][500,900]">
	<node class="android.widget.TextView" package="APP" text="协议正文" bounds="[40,10][300,80]"/>
	<node class="android.widget.ScrollView" package="APP" resource-id="APP:id/document" scrollable="true" bounds="[20,100][480,800]">
		<node class="android.widget.TextView" package="APP" text="第一段" bounds="[36,120][390,200]"/>
	</node></node></hierarchy>`

func parseDocument(t *testing.T, layout string) []Node {
	t.Helper()
	v, err := parseHierarchy([]byte(strings.ReplaceAll(layout, "APP", appID)))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestDocumentViewportRequiresOwnedScrollAndExactVisibleAnchors(t *testing.T) {
	get := func(layout string) (DocumentFrame, error) {
		return documentFrame(parseDocument(t, layout), appID, "example window", "第一段", "最后一段")
	}
	first, err := get(documentTree)
	if err != nil || first.Area != image.Rect(20, 100, 480, 800) || !first.AtStart || first.AtEnd {
		t.Fatalf("first %+v: %v", first, err)
	}
	flutterHeader := strings.Replace(documentTree, `class="android.widget.TextView" package="APP" text="协议正文"`, `class="android.view.View" package="APP" focusable="true" content-desc="协议正文"`, 1)
	if _, err := get(flutterHeader); err != nil {
		t.Fatal("Flutter accessibility heading was rejected", err)
	}
	last, err := get(strings.Replace(documentTree, "第一段", "最后一段", 1))
	if err != nil || last.AtStart || !last.AtEnd || first.Identity != last.Identity || first.visible == last.visible {
		t.Fatalf("last %+v: %v", last, err)
	}
	near, err := get(strings.Replace(documentTree, "第一段", "第一段（续）", 1))
	if err != nil || near.AtStart || near.AtEnd {
		t.Fatal("partial label treated as an anchor", err)
	}
	for _, edit := range [][2]string{
		{`text="第一段"`, `password="true" text="第一段"`},
		{`text="第一段"`, `editable="true" text="第一段"`},
		{`text="第一段"`, `resource-id="android:id/parentPanel" text="第一段"`},
		{`package="APP" text="第一段"`, `package="foreign.app" text="第一段"`},
		{`text="第一段"`, `scrollable="true" text="第一段"`},
		{`android.widget.ScrollView`, `android.widget.HorizontalScrollView`},
		{`bounds="[40,10][300,80]"`, `bounds="[40,10][300,230]"`},
		{`bounds="[20,100][480,800]"`, `bounds="[20,100][600,800]"`},
		{`text="协议正文"`, `text="返回"`},
	} {
		if _, err := get(strings.Replace(documentTree, edit[0], edit[1], 1)); !errors.Is(err, ErrUI) {
			t.Errorf("unsafe frame accepted %q: %v", edit[1], err)
		}
	}
}

func TestDocumentScrollRechecksWindowAndLastFrameBeforeAnOverlappingGesture(t *testing.T) {
	ctx := context.Background()
	f := fixture{serial: testSerial, foreground: activities}
	d := f.driver()
	layout, focus := documentTree, "Display: mDisplayId=0\n init=500x900 420dpi cur=500x900 app=500x800\n mCurrentFocus=Window{abc u0 "+appID+"/.MainActivity}"
	var gestures []string
	d.options.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
		command := strings.Join(args, " ")
		switch {
		case command == "-t 41 shell dumpsys window displays":
			return []byte(focus), nil
		case command == "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
			return []byte(strings.ReplaceAll(layout, "APP", appID)), nil
		case strings.HasPrefix(command, "-t 41 shell input swipe"):
			gestures = append(gestures, command)
			return nil, nil
		}
		return f.run(ctx, limit, exe, args...)
	}
	s, err := d.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	frame, err := s.DocumentViewport(ctx, appID, "第一段", "最后一段")
	if err != nil {
		t.Fatal(err)
	}
	if frame.ScreenSize != image.Pt(500, 900) {
		t.Fatalf("invalid primary display metrics: %v", frame.ScreenSize)
	}
	if err := s.ScrollDocument(ctx, appID, frame.Area, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DocumentViewport(ctx, appID, "第一段", "最后一段"); err != nil {
		t.Fatal(err)
	}
	layout = strings.Replace(documentTree, "第一段", "最后一段", 1)
	if err := s.ScrollDocument(ctx, appID, frame.Area, true); !errors.Is(err, ErrUI) {
		t.Fatalf("scrolled after a human moved the document: %v", err)
	}
	last, err := s.DocumentViewport(ctx, appID, "第一段", "最后一段")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ScrollDocument(ctx, appID, last.Area, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DocumentViewport(ctx, appID, "第一段", "最后一段"); err != nil {
		t.Fatal(err)
	}
	focus = "mCurrentFocus=Window{xyz u0 some.other.app/.Activity}"
	if err := s.ScrollDocument(ctx, appID, last.Area, false); !errors.Is(err, ErrForeground) {
		t.Fatalf("scrolled with a foreign focused window: %v", err)
	}
	if len(gestures) != 2 || gestures[0] != "-t 41 shell input swipe 250 625 250 275 650" || gestures[1] != "-t 41 shell input swipe 250 275 250 625 650" {
		t.Fatalf("unexpected gestures: %v", gestures)
	}
}
