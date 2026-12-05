package hitpoint

import (
	"image"
	"image/color"
	"image/draw"
	"testing"
)

func TestSingleOffCenterButtonContent(t *testing.T) {
	for _, tc := range []struct {
		name        string
		left, right int
		other       bool
		want        bool
	}{
		{"left", 18, 54, false, true}, {"right", 285, 331, false, true}, {"center", 155, 202, false, false},
		{"two independent targets", 18, 54, true, false}, {"empty", 0, 0, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, scale := range []int{1, 3} {
				for _, dark := range []bool{false, true} {
					bg, ink := color.White, color.Black
					if dark {
						bg, ink = ink, bg
					}
					base := image.Pt(51, 29)
					size := image.Pt(360, 32).Mul(scale)
					im := image.NewRGBA(image.Rectangle{Min: base, Max: base.Add(size)})
					draw.Draw(im, im.Bounds(), image.NewUniform(bg), image.Point{}, draw.Src)
					fill := func(x0, x1 int) {
						r := image.Rectangle{Min: image.Pt(x0, 6).Mul(scale), Max: image.Pt(x1, 24).Mul(scale)}
						draw.Draw(im, r.Add(base), image.NewUniform(ink), image.Point{}, draw.Src)
					}
					fill(tc.left, tc.right)
					if tc.other {
						fill(94, 111)
					}
					p, ok := Content(im)
					if ok != tc.want || ok && (p.X < tc.left*scale || p.X >= tc.right*scale || p.Y < 6*scale || p.Y >= 24*scale) {
						t.Fatalf("point %v valid %t", p, ok)
					}
				}
			}
		})
	}
}
