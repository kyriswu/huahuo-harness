package android

import (
	"image"

	"huahuo.dev/harness/runner/internal/visibility"
)

// WithinAssertionWindow filters the original matches, preserving the meaning
// of positional locators. The ordinary hierarchy and action reads keep their
// original native visibility flags.
func WithinAssertionWindow(nodes, matches []Node, app string) []Node {
	var visible []Node
	for _, n := range matches {
		if n.PackageName != app || !n.Visible {
			continue
		}
		bounds := boundsRect(n.Bounds)
		viewport := bounds
		// UiAutomator2 supplies native displayed and clipped bounds. The
		// hierarchy path can additionally check the window and scroll parents.
		if n.helperRef == "" {
			for parent := n.Parent; parent >= 0; parent = nodes[parent].Parent {
				ancestor := nodes[parent]
				if ancestor.Scrollable || ancestor.Parent < 0 {
					viewport = viewport.Intersect(boundsRect(ancestor.Bounds))
				}
			}
		}
		if visibility.InWindow(n.Visible, bounds, viewport) {
			visible = append(visible, n)
		}
	}
	return visible
}

func boundsRect(b Bounds) image.Rectangle {
	return image.Rectangle{Min: image.Pt(b.Left, b.Top), Max: image.Pt(b.Right, b.Bottom)}
}
