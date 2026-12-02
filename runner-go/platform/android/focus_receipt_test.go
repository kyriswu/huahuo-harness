package android

import (
	"image"
	"image/color"
	"image/draw"
	"testing"
)

func TestFocusedDescriptionMatchesUniqueVisibleAppControl(t *testing.T) {
	const app = "com.example.focus"
	body := Node{PackageName: app, ClassName: "android.view.View", Description: "正文", Visible: true, Focusable: true, Enabled: true, Focused: true}
	title := Node{PackageName: app, ClassName: "android.widget.EditText", Description: "标题", Visible: true, Focusable: true, Enabled: true}
	target := Locator{Using: "xpath", Value: "//*[@content-desc='正文' and @focused='true']"}
	if NeedsExtendedUI(target) {
		t.Error("a named focused control should be readable without launching the helper")
	}
	for _, tc := range []struct {
		name  string
		nodes []Node
		want  int
	}{
		{"body", []Node{title, body}, 1},
		{"title", []Node{{PackageName: app, Description: "标题", Visible: true, Focused: true}, {PackageName: app, Description: "正文", Visible: true}}, 0},
		{"ambiguous", []Node{title, body, body}, 0},
		{"other package", []Node{title, {PackageName: "other", Description: "正文", Visible: true, Focused: true}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Match(tc.nodes, app, target)
			if err != nil || len(got) != tc.want {
				t.Fatalf("matches=%+v, err=%v", got, err)
			}
		})
	}
}

func TestScreenFocusRequiresABlinkInsideTheOriginalField(t *testing.T) {
	bounds := image.Rect(0, 0, 180, 320)
	field := image.Rect(15, 85, 160, 115)
	plain := func() *image.RGBA {
		f := image.NewRGBA(bounds)
		draw.Draw(f, bounds, image.White, image.Point{}, draw.Src)
		for _, r := range []image.Rectangle{image.Rect(20, 55, 66, 60), image.Rect(21, 92, 81, 95)} {
			draw.Draw(f, r, image.Black, image.Point{}, draw.Src)
		}
		return f
	}
	paint := func(f *image.RGBA, stroke image.Rectangle) {
		draw.Draw(f, stroke, &image.Uniform{C: color.RGBA{R: 155, G: 54, B: 30, A: 255}}, image.Point{}, draw.Src)
	}
	body := image.Rect(15, 85, 17, 112)
	title := image.Rect(18, 42, 20, 69)
	keyboard := image.Rect(0, 230, 180, 320)
	for _, tc := range []struct {
		name                 string
		first, second, third image.Rectangle
		pageChanged          bool
		want                 bool
	}{
		{"body blink", body, image.Rectangle{}, body, false, true},
		{"body blink starts invisible", image.Rectangle{}, body, image.Rectangle{}, false, true},
		{"title blink", title, image.Rectangle{}, title, false, false},
		{"only keyboard", keyboard, keyboard, keyboard, false, false},
		{"steady line", body, body, body, false, false},
		{"different cursor positions", body, image.Rectangle{}, body.Add(image.Pt(4, 0)), false, false},
		{"body area replaced", body, image.Rectangle{}, body, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before, a, b, c := plain(), plain(), plain(), plain()
			paint(a, tc.first)
			paint(b, tc.second)
			paint(c, tc.third)
			if tc.pageChanged {
				for _, f := range []*image.RGBA{a, b, c} {
					paint(f, image.Rect(40, 100, 100, 104))
				}
			}
			var frames focusFrames
			var got bool
			for _, frame := range []image.Image{a, a, b, b, b, c} {
				got = frames.observe(before, frame, field) || got
			}
			if got != tc.want {
				t.Fatalf("focusBlink=%t, want %t", got, tc.want)
			}
		})
	}
}
