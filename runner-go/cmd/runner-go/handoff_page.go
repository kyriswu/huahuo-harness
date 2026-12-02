package main

import (
	"context"
	"encoding/xml"
	"image"
	"io"
	"strconv"
	"strings"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/runner"
)

// A conservative native layout: unknown/opaque classes, foreign overlays, input
// fields, images, arbitrary descriptions and on-screen user data all veto capture.
func (s *androidSession) HandoffPage(ctx context.Context, approved []string) (*runner.HandoffPage, error) {
	nodes, err := s.Session.Hierarchy(ctx, s.appID)
	if err != nil {
		return nil, mapAndroidReadError(err)
	}
	return publicAndroidPage(nodes, s.appID, approved), nil
}
func publicAndroidPage(nodes []android.Node, app string, approved []string) *runner.HandoffPage {
	page := &runner.HandoffPage{}
	hasChild := make([]bool, len(nodes))
	for i, node := range nodes {
		if node.Visible && node.Parent >= 0 && node.Parent < i {
			hasChild[node.Parent] = true
		}
	}
	for i, node := range nodes {
		if !node.Visible {
			continue
		}
		if node.PackageName != app || node.Password || strings.Contains(node.ResourceID, "android:id/parentPanel") {
			return nil
		}
		page.Width = max(page.Width, node.Bounds.Right)
		page.Height = max(page.Height, node.Bounds.Bottom)
		label := ""
		for _, field := range []string{node.Text, node.Description} {
			field = strings.TrimSpace(field)
			if field == "" {
				continue
			}
			if !runner.PublicHandoffLabel(field, approved) || label != "" && label != field {
				return nil
			}
			label = field
		}
		switch node.ClassName {
		case "android.widget.FrameLayout", "android.widget.LinearLayout", "android.widget.RelativeLayout", "android.widget.ScrollView", "android.widget.ListView", "android.view.ViewGroup", "androidx.recyclerview.widget.RecyclerView", "androidx.constraintlayout.widget.ConstraintLayout":
			if label != "" || !hasChild[i] {
				return nil
			}
		case "android.widget.TextView", "android.widget.Button":
			if label == "" {
				return nil
			}
			heading := node.ClassName == "android.widget.TextView" && !node.Clickable &&
				(strings.HasSuffix(node.ResourceID, "/toolbar_title") || strings.HasSuffix(node.ResourceID, "/action_bar_title"))
			clickable := node.Clickable && node.Enabled
			for parent := node.Parent; node.Enabled && !clickable && parent >= 0 && parent < i; {
				parentNode := nodes[parent]
				clickable = parentNode.Enabled && parentNode.Clickable
				if parentNode.Parent >= parent {
					break
				}
				parent = parentNode.Parent
			}
			page.Labels = append(page.Labels, runner.HandoffPageLabel{Static: !clickable, Heading: heading, Text: label, Bounds: image.Rect(node.Bounds.Left, node.Bounds.Top, node.Bounds.Right, node.Bounds.Bottom)})
		default:
			return nil
		}
	}
	if len(page.Labels) == 0 || len(page.Labels) > 30 {
		return nil
	}
	return page
}

func (s iosSession) HandoffPage(ctx context.Context, approved []string) (*runner.HandoffPage, error) {
	tree, err := s.Session.HandoffSource(ctx)
	if err != nil {
		return nil, mapIOSError(err)
	}
	return publicIOSPage(tree, approved), nil
}
func publicIOSPage(tree string, approved []string) *runner.HandoffPage {
	if len(tree) == 0 || len(tree) > 2<<20 {
		return nil
	}
	page := &runner.HandoffPage{ScreenPoints: true}
	dec := xml.NewDecoder(strings.NewReader(tree))
	depth, hidden, apps, nodes := 0, 0, 0, 0
	var emptyContainer [98]bool
	var navigationBar [98]bool
	var actionable [98]bool
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil
		}
		switch el := tok.(type) {
		case xml.StartElement:
			depth++
			nodes++
			if depth > 96 || nodes > 12000 {
				return nil
			}
			if hidden != 0 {
				continue
			}
			if depth == 1 && el.Name.Local == "AppiumAUT" {
				continue
			}
			a := map[string]string{}
			for _, v := range el.Attr {
				a[v.Name.Local] = v.Value
			}
			if a["type"] != el.Name.Local {
				return nil
			}
			if a["visible"] == "false" {
				hidden = depth
				continue
			}
			if a["visible"] != "true" {
				return nil
			}
			emptyContainer[depth-1] = false
			actionable[depth] = a["enabled"] == "true" && (actionable[depth-1] || el.Name.Local == "XCUIElementTypeButton" || el.Name.Local == "XCUIElementTypeCell")
			navigationBar[depth] = navigationBar[depth-1] || el.Name.Local == "XCUIElementTypeNavigationBar"
			rect := func() (image.Rectangle, bool) {
				var v [4]int
				for i, key := range []string{"x", "y", "width", "height"} {
					value, e := strconv.Atoi(a[key])
					if e != nil || value < 0 || value > 8192 {
						return image.Rectangle{}, false
					}
					v[i] = value
				}
				return image.Rect(v[0], v[1], v[0]+v[2], v[1]+v[3]), v[2] > 0 && v[3] > 0
			}
			switch el.Name.Local {
			case "XCUIElementTypeApplication":
				box, ok := rect()
				if !ok || box.Min != (image.Point{}) || depth > 2 {
					return nil
				}
				apps++
				page.Width, page.Height = box.Dx(), box.Dy()
			case "XCUIElementTypeWindow", "XCUIElementTypeOther", "XCUIElementTypeNavigationBar", "XCUIElementTypeTabBar", "XCUIElementTypeScrollView", "XCUIElementTypeTable", "XCUIElementTypeCell", "XCUIElementTypeCollectionView":
				emptyContainer[depth] = true
				for _, k := range []string{"label", "value", "name"} {
					if a[k] != "" && !runner.PublicHandoffLabel(a[k], approved) {
						return nil
					}
				}
			case "XCUIElementTypeStaticText", "XCUIElementTypeButton":
				label := a["label"]
				if !runner.PublicHandoffLabel(label, approved) {
					return nil
				}
				for _, k := range []string{"value", "name"} {
					if a[k] != "" && a[k] != label {
						return nil
					}
				}
				box, ok := rect()
				if !ok {
					return nil
				}
				page.Labels = append(page.Labels, runner.HandoffPageLabel{Static: !actionable[depth], Heading: el.Name.Local == "XCUIElementTypeStaticText" && navigationBar[depth], Text: label, Bounds: box})
			default:
				return nil
			}
		case xml.EndElement:
			if hidden == 0 && emptyContainer[depth] {
				return nil
			}
			emptyContainer[depth] = false
			if hidden == depth {
				hidden = 0
			}
			depth--
		case xml.Directive:
			return nil
		}
	}
	if apps != 1 || depth != 0 || len(page.Labels) == 0 || len(page.Labels) > 30 {
		return nil
	}
	return page
}

func (s *androidSession) RememberHandoffApp(ctx context.Context) {
	s.handoffOrigin = s.Session.HandoffOrigin(ctx, s.appID)
}
func (s *androidSession) RestoreHandoffFromHome(ctx context.Context, reserve func() error) (bool, error) {
	return s.Session.RestoreHandoffTask(ctx, s.handoffOrigin, reserve)
}

func (s iosSession) RememberHandoffApp(context.Context) {}
func (s iosSession) springboardHome(ctx context.Context) bool {
	app, err := s.Foreground(ctx)
	if err != nil || app != "com.apple.springboard" {
		return false
	}
	locked, err := s.IsLocked(ctx)
	if err != nil || locked {
		return false
	}
	state, err := s.AppState(ctx)
	if err != nil || state != 2 && state != 3 {
		return false
	}
	alert, err := s.CurrentAlert(ctx)
	if err != nil || alert != nil {
		return false
	}
	// SpringBoard owns the lock screen, switcher and control center as well.
	// Require the home-icon grid itself and multiple currently hittable icons.
	grid, err := s.FindAll(ctx, "-ios predicate string", `visible == 1 AND (name == "Home screen icons" OR name == "Home Screen icons" OR name == "SBIconListView")`)
	if err != nil || len(grid) != 1 {
		return false
	}
	icons, err := s.FindAll(ctx, "-ios predicate string", `type == "XCUIElementTypeIcon" AND visible == 1 AND hittable == 1`)
	return err == nil && len(icons) > 1
}
func (s iosSession) RestoreHandoffFromHome(ctx context.Context, reserve func() error) (bool, error) {
	if !s.springboardHome(ctx) {
		return false, nil
	}
	// A user may have opened another app while XCTest was querying the home grid.
	app, err := s.Foreground(ctx)
	if err != nil || app != "com.apple.springboard" {
		return false, err
	}
	locked, err := s.IsLocked(ctx)
	if err != nil || locked {
		return false, err
	}
	state, err := s.AppState(ctx)
	if err != nil || state != 2 && state != 3 {
		return false, err
	}
	if err := reserve(); err != nil {
		return false, err
	}
	err = s.Activate(ctx)
	return err == nil, err
}
