package main

import (
	"huahuo.dev/harness/runner/platform/android"
	"testing"
)

func TestHandoffLayoutReportsTabNamesAndExcludesFormValues(t *testing.T) {
	const app = "com.example.app"
	tab := android.Node{Visible: true, PackageName: app, ClassName: "android.view.View", Description: "专题列表\n第 1 个标签，共 2 个", Parent: -1, Bounds: android.Bounds{Left: 36, Top: 267, Right: 339, Bottom: 405}}
	other := tab
	other.Description = "帮助中心\n第 2 个标签，共 2 个"
	other.Bounds.Left = 340
	other.Bounds.Right = 650
	unknown := androidHandoffLayout([]android.Node{tab, other}, app, nil, "run")
	if len(unknown.Labels) != 1 || unknown.Labels[0] != "帮助中心" {
		t.Fatal(unknown)
	}
	public := androidHandoffLayout([]android.Node{tab, other}, app, []string{"专题列表"}, "run")
	if len(public.Marks) != 2 || len(public.Labels) != 2 {
		t.Fatal(public)
	}
	field := tab
	field.ClassName = "android.widget.EditText"
	field.Text = "secret"
	field.Description = ""
	a := androidHandoffLayout([]android.Node{tab, other, field}, app, nil, "run")
	field.Text = "changed"
	b := androidHandoffLayout([]android.Node{tab, other, field}, app, nil, "run")
	if !a.InProgress || len(a.Labels) != 0 || len(a.Marks) != len(b.Marks) || len(a.Marks) != 2 {
		t.Fatal(a, b)
	}

}

func TestIOSHandoffLayoutIgnoresHiddenKeyboardAndSecureContents(t *testing.T) {
	const start = `<AppiumAUT><XCUIElementTypeApplication visible="true" type="XCUIElementTypeApplication"><XCUIElementTypeButton visible="true" type="XCUIElementTypeButton" label="Start"/><XCUIElementTypeButton visible="true" type="XCUIElementTypeButton" label="Info"/>`
	const end = `</XCUIElementTypeApplication></AppiumAUT>`
	p := iosHandoffLayout(start+`<XCUIElementTypeSecureTextField visible="true" type="XCUIElementTypeSecureTextField" label="private" value="secret"/>`+end, nil, "case")
	if p == nil || !p.InProgress || len(p.Marks) != 2 || len(p.Labels) != 0 {
		t.Fatal(p)
	}
	p = iosHandoffLayout(start+`<XCUIElementTypeKeyboard visible="false" type="XCUIElementTypeKeyboard"/>`+end, nil, "case")
	if p == nil || p.InProgress || len(p.Marks) != 2 {
		t.Fatal(p)
	}
}
