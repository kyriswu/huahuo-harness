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
			if err != nil || len(nodes) != 2 || nodes[1].Visible != tc.want {
				t.Fatal(nodes, err)
			}
		})
	}
}
