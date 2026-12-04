package ios

import (
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"

	"huahuo.dev/harness/runner/protocol"
)

// Native tab selectors carry the role through the final WDA lookup. A static
// label or an ordinary same-named button elsewhere cannot receive the tap.
func (s *Session) LiveNavigationTabs(ctx context.Context) (map[string]protocol.Locator, error) {
	tabs, _, err := s.observeNavigationTabs(ctx, false)
	return tabs, err
}

func (s *Session) UnselectedTabReferences(ctx context.Context) (map[string]bool, error) {
	_, refs, err := s.observeNavigationTabs(ctx, true)
	return refs, err
}

func (s *Session) observeNavigationTabs(ctx context.Context, includeLabels bool) (map[string]protocol.Locator, map[string]bool, error) {
	raw, err := s.HandoffSource(ctx)
	if err != nil {
		return nil, nil, err
	}
	var name string
	if target := s.targetName.Load(); target != nil {
		name = *target
	}
	tabs := iosNavigationTabs(raw, s.appID, name)
	// WDA sources can omit selected/hittable. Resolve each scoped selector
	// without retaining its element ID across the cloud call.
	refs := map[string]bool{}
	for _, label := range slices.Sorted(maps.Keys(tabs)) {
		loc := tabs[label]
		ref, err := s.FindUnique(ctx, loc.Using, loc.Value)
		if err != nil {
			return nil, nil, err
		}
		if ref == "" {
			delete(tabs, label)
			continue
		}
		if includeLabels {
			refs[ref] = true
			children, err := s.FindAll(ctx, loc.Using, loc.Value+fmt.Sprintf("/**/XCUIElementTypeStaticText[`visible == 1 AND label == '%s'`]", label))
			if err != nil {
				return nil, nil, err
			}
			for _, child := range children {
				refs[child] = true
			}
		}
	}
	return tabs, refs, nil
}

func iosNavigationTabs(raw, app, name string) map[string]protocol.Locator {
	if len(raw) == 0 || len(raw) > 2<<20 || app == "" {
		return nil
	}
	var root docElement
	decoder := xml.NewDecoder(strings.NewReader(raw))
	if decoder.Decode(&root) != nil || decoder.Decode(&docElement{}) != io.EOF {
		return nil
	}
	if root.XMLName.Local == "AppiumAUT" && len(root.Children) == 1 {
		root = root.Children[0]
	}
	// Some WDA versions expose only the app name in /source. Bind it to
	// the target bundle name independently observed by Foreground.
	if root.Type != "XCUIElementTypeApplication" || root.Bundle != "" && root.Bundle != app ||
		root.Bundle == "" && (name == "" || root.Name != name) {
		return nil
	}

	tabs := map[string]protocol.Locator{}
	seen := map[string]bool{}
	windows, bars, nodes := 0, 0, 0
	var visit func(*docElement, int, string) bool
	visit = func(n *docElement, depth int, parent string) bool {
		nodes++
		if nodes > 12000 || depth > 64 || n.Type != n.XMLName.Local || n.XMLName.Space != "" {
			return false
		}
		if n.Visible == "false" {
			return true
		}
		if n.Visible != "true" || depth == 1 && n.Type != "XCUIElementTypeWindow" || strings.HasSuffix(n.Type, "TextField") || strings.HasSuffix(n.Type, "TextView") {
			return false
		}
		switch n.Type {
		case "XCUIElementTypeKeyboard", "XCUIElementTypeAlert", "XCUIElementTypeSheet", "XCUIElementTypeWebView",
			"XCUIElementTypePopover", "XCUIElementTypeSearchField":
			return false
		case "XCUIElementTypeApplication":
			if depth != 0 {
				return false
			}
		case "XCUIElementTypeWindow":
			windows++
			if depth != 1 {
				return false
			}
		case "XCUIElementTypeTabBar":
			if n.Enabled != "true" || windows != 1 {
				return false
			}
			bars++
		case "XCUIElementTypeButton":
			if parent == "XCUIElementTypeTabBar" && protocol.LiveNavigationTabLabel(n.Label) {
				if seen[n.Label] {
					delete(tabs, n.Label)
				} else if n.Enabled == "true" && (n.Selected == "" || n.Selected == "false") && (n.Value == "" || n.Value == "0") {
					// XCTest's selected predicate also covers source formats which
					// expose the selection only through the native element property.
					tabs[n.Label] = protocol.Locator{Using: "-ios class chain", Value: fmt.Sprintf(
						"**/XCUIElementTypeTabBar[`visible == 1 AND enabled == 1`]/XCUIElementTypeButton[`visible == 1 AND enabled == 1 AND hittable == 1 AND selected == 0 AND label == '%s'`]", n.Label)}
				}
				seen[n.Label] = true
			}
		}
		for i := range n.Children {
			if !visit(&n.Children[i], depth+1, n.Type) {
				return false
			}
		}
		return true
	}
	if !visit(&root, 0, "") || windows != 1 || bars != 1 {
		return nil
	}
	return tabs
}
