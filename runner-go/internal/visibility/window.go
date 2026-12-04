package visibility

import "image"

// InWindow combines the platform's evidence for the matched element
// with its position in the observed window. A rectangle alone proves nothing.
func InWindow(native bool, bounds, viewport image.Rectangle) bool {
	return native && !bounds.Empty() && !viewport.Empty() && bounds.Overlaps(viewport)
}
