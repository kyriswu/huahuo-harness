// Package hitpoint refines a native button's hit point when its artwork occupies
// a single small part of an otherwise blank row. It never identifies controls.
package hitpoint

import (
	"image"
	"image/color"
)

func delta(a, b uint8) int {
	if a > b {
		return int(a - b)
	}
	return int(b - a)
}

func Wide(size image.Point) bool {
	return size.Y >= 8 && size.X >= 6*size.Y
}

// Content returns a point inside the one compact group of marks on a plain
// button. Coordinates are relative to the image bounds, in image pixels.
func Content(im image.Image) (image.Point, bool) {
	b := im.Bounds()
	w, h := b.Dx(), b.Dy()
	if !Wide(b.Size()) || w > 8192 || h > 512 {
		return image.Point{}, false
	}
	rgb := func(x, y int) color.NRGBA {
		return color.NRGBAModel.Convert(im.At(b.Min.X+x, b.Min.Y+y)).(color.NRGBA)
	}
	distance := func(a, b color.NRGBA) int {
		return max(delta(a.R, b.R), delta(a.G, b.G), delta(a.B, b.B))
	}
	bg := rgb(w/2, 0)
	left, right, top, bottom, count := w, -1, h, -1, 0
	for x := 0; x < w; x++ {
		first := true
		for y := 0; y < h; y++ {
			p := rgb(x, y)
			diff := distance(p, bg)
			if p.A != 255 || ((y == 0 || y == h-1 || x == 0 || x == w-1) && diff > 16) {
				return image.Point{}, false
			}
			if diff < 56 {
				continue
			}
			if first && right >= 0 && x-right > h/2 {
				return image.Point{}, false
			}
			left, right, top, bottom = min(left, x), x, min(top, y), max(bottom, y)
			count++
			first = false
		}
	}
	cw, ch := right-left+1, bottom-top+1
	if ch < h/5 || cw < ch/2 || cw > w/3 || count < cw*ch/12 || (left <= w/2+h/2 && right >= w/2-h/2) {
		return image.Point{}, false
	}
	// Prefer an actual mark; whitespace between letters may be outside a hit area.
	center := image.Pt((left+right)/2, (top+bottom)/2)
	best, nearest := center, w*w+h*h
	for y := top; y <= bottom; y++ {
		for x := left; x <= right; x++ {
			dx, dy := x-center.X, y-center.Y
			if d := dx*dx + dy*dy; d < nearest && distance(rgb(x, y), bg) >= 56 {
				best, nearest = image.Pt(x, y), d
			}
		}
	}
	return best, true
}
