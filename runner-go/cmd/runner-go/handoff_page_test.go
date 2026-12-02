package main

import (
	"huahuo.dev/harness/runner/platform/android"
	"strings"
	"testing"
)

func TestAndroidHandoffPrivacyAndNavigationRole(t *testing.T) {
	const app = "com.fixture.app"
	root := android.Node{PackageName: app, ClassName: "android.widget.FrameLayout", Visible: true, Parent: -1, Bounds: android.Bounds{Right: 400, Bottom: 800}}
	label := android.Node{PackageName: app, ClassName: "android.widget.TextView", Text: "设备列表", ResourceID: app + ":id/toolbar_title", Enabled: true, Visible: true, Parent: 0, Bounds: android.Bounds{Left: 10, Top: 60, Right: 110, Bottom: 90}}
	for _, name := range []string{"heading", "button", "unapproved content", "payment", "password-node", "image", "overlay", "empty leaf"} {
		n := label
		switch name {
		case "button":
			n.ClassName = "android.widget.Button"
			n.Clickable = true
		case "unapproved content":
			n.Description = "03:私人标识"
		case "payment":
			n.Text = "付款"
		case "password-node":
			n.Password = true
		case "image":
			n.ClassName = "android.widget.ImageView"
		case "overlay":
			n.PackageName = "com.android.systemui"
		case "empty leaf":
			n.ClassName = "android.widget.FrameLayout"
			n.Text = ""
		}
		page := publicAndroidPage([]android.Node{root, n}, app, nil)
		if name == "button" || name == "heading" {
			if page == nil || len(page.Labels) != 1 || page.Labels[0].Heading != (name == "heading") || page.Labels[0].Static != (name == "heading") {
				t.Fatal(name, page)
			}
		} else if page != nil {
			t.Fatal("captured", name)
		}
	}
}

func TestIOSHandoffPrivacyAndNavigationRole(t *testing.T) {
	wrap := func(leaf string) string {
		return `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" visible="true" x="0" y="0" width="375" height="812"><XCUIElementTypeNavigationBar type="XCUIElementTypeNavigationBar" visible="true" label="设备列表">` + leaf + `</XCUIElementTypeNavigationBar></XCUIElementTypeApplication></AppiumAUT>`
	}
	leaf := `<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" visible="true" enabled="true" label="设备列表" x="12" y="65" width="50" height="22"/>`
	page := publicIOSPage(wrap(leaf), nil)
	if page == nil || !page.Labels[0].Heading || !page.Labels[0].Static {
		t.Fatal(page)
	}
	button := strings.ReplaceAll(leaf, "StaticText", "Button")
	page = publicIOSPage(wrap(button), nil)
	if page == nil || page.Labels[0].Heading || page.Labels[0].Static {
		t.Fatal(page)
	}
	for _, unsafe := range []string{strings.ReplaceAll(leaf, "StaticText", "SecureTextField"), strings.ReplaceAll(leaf, "设备列表", "测试员的私人文字"), strings.ReplaceAll(leaf, "StaticText", "WebView"), strings.ReplaceAll(leaf, "StaticText", "Image"), strings.ReplaceAll(leaf, "StaticText", "Other")} {
		if publicIOSPage(wrap(unsafe), nil) != nil {
			t.Fatal("accepted restricted tree")
		}
	}
}
