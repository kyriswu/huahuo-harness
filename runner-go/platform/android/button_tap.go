package android

import (
	"bytes"
	"context"
	"image"
	"image/png"

	"huahuo.dev/harness/runner/internal/hitpoint"
)

// For an ordinary verified tap the native hierarchy already provides the
// locator, role and device-pixel bounds. Refine only a single leaf button.
func (s *Session) tapVerifiedTarget(ctx context.Context, app string, target Locator) error {
	if NeedsExtendedUI(target) {
		return s.TapTarget(ctx, app, target)
	}
	nodes, err := s.Hierarchy(ctx, app)
	if err != nil {
		return err
	}
	matches, err := Match(nodes, app, target)
	if err != nil {
		return err
	}
	if len(matches) != 1 || !matches[0].Enabled {
		return ErrLocator
	}
	n := matches[0]
	b := n.Bounds
	area := image.Rect(b.Left, b.Top, b.Right, b.Bottom)
	if n.ClassName != "android.widget.Button" || !n.Clickable || !n.Visible || n.Password || n.Editable || n.Text == "" && n.Description == "" || !hitpoint.Wide(area.Size()) {
		return s.Tap(ctx, app, b)
	}
	for _, child := range nodes {
		if child.Parent >= 0 && child.Parent < len(nodes) && nodes[child.Parent] == n {
			return s.Tap(ctx, app, b)
		}
	}
	raw, err := s.Screenshot(ctx, app)
	if err != nil {
		return err
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width*cfg.Height > 16<<20 || !area.In(image.Rect(0, 0, cfg.Width, cfg.Height)) {
		return s.Tap(ctx, app, b)
	}
	im, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	crop, ok := im.(interface {
		SubImage(image.Rectangle) image.Image
	})
	if !ok {
		return s.Tap(ctx, app, b)
	}
	point, ok := hitpoint.Content(crop.SubImage(area))
	if !ok {
		return s.Tap(ctx, app, b)
	}
	current, ok, err := s.Find(ctx, app, target)
	if err != nil {
		return err
	}
	if !ok || current != n {
		return ErrLocator
	}
	x, y := b.Left+point.X, b.Top+point.Y
	return s.Tap(ctx, app, Bounds{x, y, x + 1, y + 1})
}
