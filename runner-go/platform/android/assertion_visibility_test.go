package android

import (
	"fmt"
	"testing"
)

func TestRetainedAndroidNodeMustBeVisibleInsideItsOwnWindow(t *testing.T) {
	for _, tc := range []struct {
		name, bounds, visible string
		want                  bool
	}{
		{"on screen", "[10,20][80,90]", "true", true},
		{"partially in view", "[0,185][80,210]", "true", true},
		{"below window", "[0,200][80,250]", "true", false},
		{"native hidden", "[10,20][80,90]", "false", false},
		{"empty", "[10,20][10,20]", "true", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			xml := fmt.Sprintf(`<hierarchy><node package="com.example.app" bounds="[0,0][100,200]"><node package="com.example.app" class="android.widget.ImageView" content-desc="receipt" visible-to-user="%s" bounds="%s"/></node></hierarchy>`, tc.visible, tc.bounds)
			nodes, err := parseHierarchy([]byte(xml))
			if err != nil || len(nodes) != 2 {
				t.Fatal(nodes, err)
			}
			const app = "com.example.app"
			target := Locator{Using: "accessibility id", Value: "receipt"}
			matches, err := matchVisibleNodes(nodes, app, target)
			if err != nil {
				t.Fatal(err)
			}
			ordinaryVisible := tc.visible == "true" && tc.name != "empty"
			if (len(matches) > 0) != ordinaryVisible {
				t.Fatal("ordinary matching changed", matches)
			}
			if visible := WithinAssertionWindow(nodes, matches, app); (len(visible) > 0) != tc.want {
				t.Fatal("unexpected assertion result", visible)
			}
		})
	}
}

func TestAndroidHelperAssertionRequiresNativeVisibilityWithArea(t *testing.T) {
	const app = "com.example.app"
	matches := []Node{
		{PackageName: app, helperRef: "visible", Bounds: Bounds{0, 0, 10, 10}, Visible: true},
		{PackageName: app, helperRef: "hidden", Bounds: Bounds{0, 0, 10, 10}},
		{PackageName: app, helperRef: "empty", Visible: true},
	}
	if result := WithinAssertionWindow(nil, matches, app); len(result) != 1 || result[0].helperRef != "visible" {
		t.Fatal("unexpected helper assertion result", result)
	}
}
