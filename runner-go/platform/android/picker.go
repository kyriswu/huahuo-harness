package android

import (
	"context"
	"image"
	"strings"
	"unicode"
)

// A match must be a labelled item inside the native directory or thumbnail
// grid. Toolbars, album tabs and text elsewhere in the tree cannot select it.
func pickerTargets(surface systemSurface, nodes []Node, kind, label string) []Node {
	if label == "" || len(label) > 256 || label != strings.TrimSpace(label) || strings.ContainsAny(label, "/\\") || strings.IndexFunc(label, unicode.IsControl) >= 0 {
		return nil
	}
	prefix := surface.owner + ":id/"
	var matches []Node
	for i, n := range nodes {
		if !n.Visible || !n.Enabled || (!hasLabel(n, label)) {
			continue
		}
		switch kind {
		case "file":
			if n.ResourceID != "android:id/title" || n.ClassName != "android.widget.TextView" {
				continue
			}
		case "photo":
			if n.ResourceID != prefix+"icon_thumbnail" {
				continue
			}
		default:
			return nil
		}
		clickable, inGrid := false, false
		for j := i; j >= 0; j = nodes[j].Parent {
			p := nodes[j]
			if p.PackageName != surface.owner || !p.Visible || !p.Enabled {
				break
			}
			if kind == "file" && p.ResourceID == prefix+"dir_list" || kind == "photo" && p.ResourceID == prefix+"picker_tab_recyclerview" {
				inGrid = true
				break
			}
			clickable = clickable || p.Clickable
			if p.Parent >= j {
				break
			}
		}
		b := n.Bounds
		area := image.Rect(b.Left, b.Top, b.Right, b.Bottom)
		if clickable && inGrid && !area.Empty() && area.In(image.Rectangle{Max: surface.screen}) {
			matches = append(matches, n)
		}
	}
	return matches
}

func (s *Session) PickerItems(ctx context.Context, app, kind, label string) (bool, int, error) {
	frame, nodes, err := s.surfaceNodes(ctx, app, kind)
	return frame.record != "", len(pickerTargets(frame, nodes, kind, label)), err
}

func (s *Session) ChoosePickerItem(ctx context.Context, app, kind, label string) error {
	frame, nodes, err := s.surfaceNodes(ctx, app, kind)
	if err != nil {
		return err
	}
	targets := pickerTargets(frame, nodes, kind, label)
	if len(targets) != 1 {
		return ErrLocator
	}
	return s.tapSurface(ctx, app, kind, frame, targets[0].Bounds)
}
