package ios

import (
	"context"
	"encoding/xml"
	"image"
	"io"
	"net/http"
	"slices"
	"strings"
)

// ElementVisibility corroborates a disputed displayed flag for a single existing
// element. Bind XCTest's hit test to its WDA identity, never to a caption,
// sibling's coordinates, or a second match of the business locator.
func (s *Session) ElementVisibility(ctx context.Context, ref string) (bool, image.Rectangle, image.Rectangle, error) {
	var empty image.Rectangle
	if !resourcePattern.MatchString(ref) {
		return false, empty, empty, nil
	}
	kindReply, err := s.elementCommand(ctx, http.MethodGet, ref, "/name", nil)
	if err != nil {
		return false, empty, empty, err
	}
	kind, err := decodeValue[string](kindReply)
	if err != nil {
		return false, empty, empty, err
	}
	switch kind {
	case "XCUIElementTypeImage", "XCUIElementTypeStaticText", "XCUIElementTypeButton",
		"XCUIElementTypeLink", "XCUIElementTypeTextField", "XCUIElementTypeSecureTextField",
		"XCUIElementTypeTextView", "XCUIElementTypeSearchField", "XCUIElementTypeSwitch",
		"XCUIElementTypeSlider", "XCUIElementTypeCell", "XCUIElementTypePicker":
	default:
		return false, empty, empty, nil
	}
	query := "type == '" + kind + "' AND accessible == 1 AND hittable == 1"
	ids, err := s.FindAll(ctx, "-ios predicate string", query)
	if err != nil || !slices.Contains(ids, ref) {
		return false, empty, empty, err
	}
	readArea := func() (image.Rectangle, error) {
		response, err := s.elementCommand(ctx, http.MethodGet, ref, "/rect", nil)
		if err != nil {
			return empty, err
		}
		geometry, err := decodeValue[docGeometry](response)
		return geometry.rect(), err
	}
	area, err := readArea()
	if err != nil || area.Empty() {
		return false, empty, empty, err
	}
	source, err := s.HandoffSource(ctx)
	if err != nil {
		return false, empty, empty, err
	}
	var name string
	if target := s.targetName.Load(); target != nil {
		name = *target
	}
	window := unobstructedElementWindow(source, s.appID, name, kind, area)
	if window.Empty() {
		return false, area, window, nil
	}
	// Discard the frame if the underlying element disappeared or lost its hit
	// point while the tree was being read.
	ids, err = s.FindAll(ctx, "-ios predicate string", query)
	if err != nil || !slices.Contains(ids, ref) {
		return false, area, window, err
	}
	current, err := readArea()
	return current == area, area, window, err
}

func unobstructedElementWindow(source, app, name, kind string, area image.Rectangle) image.Rectangle {
	var root docElement
	decoder := xml.NewDecoder(strings.NewReader(source))
	if area.Empty() || app == "" || len(source) > 2<<20 || decoder.Decode(&root) != nil || decoder.Decode(&docElement{}) != io.EOF {
		return image.Rectangle{}
	}
	if root.XMLName.Local == "AppiumAUT" && len(root.Children) == 1 {
		root = root.Children[0]
	}
	if root.Bundle != "" && root.Bundle != app || root.Bundle == "" && (name == "" || root.Name != name) {
		return image.Rectangle{}
	}
	screen, ok := root.bounds()
	if !ok || root.Type != "XCUIElementTypeApplication" || root.Visible != "true" || !area.In(screen) {
		return image.Rectangle{}
	}
	// The target may have generic ancestors whose AX visibility is also
	// misreported. Require its actual window, clip through scrolling parents,
	// and reject overlapping visible leaf content from other branches.
	var window image.Rectangle
	matches, windows := 0, 0
	obstructed := false
	var visit func(*docElement, image.Rectangle, int)
	visit = func(n *docElement, viewport image.Rectangle, depth int) {
		if depth > 64 || n.XMLName.Local != n.Type || n.XMLName.Space != "" {
			obstructed = true
			return
		}
		if obstructed {
			return
		}
		rect, valid := n.bounds()
		if len(n.Children) > 0 && n.Visible != "true" {
			// Hidden generic semantics groups can contain exposed children.
			// A hidden window or actual control cannot attest its descendants.
			if n.Type != "XCUIElementTypeOther" || n.Accessible != "false" || n.Enabled != "true" {
				// Count co-located images even in a hidden branch so a sibling
				// cannot supply window evidence for this element.
				viewport = image.Rectangle{}
			}
		}
		switch n.Type {
		case "XCUIElementTypeAlert", "XCUIElementTypeSheet", "XCUIElementTypePopover", "XCUIElementTypeKeyboard":
			if n.Visible == "true" {
				obstructed = true
			}
		case "XCUIElementTypeWindow":
			if depth != 1 {
				obstructed = true
				return
			}
			viewport = image.Rectangle{}
			if n.Visible == "true" {
				windows++
			}
			if valid && n.Visible == "true" {
				viewport = rect.Intersect(screen)
			}
		case "XCUIElementTypeScrollView", "XCUIElementTypeCollectionView", "XCUIElementTypeTable":
			viewport = viewport.Intersect(rect)
		case "XCUIElementTypeImage", "XCUIElementTypeStaticText", "XCUIElementTypeButton",
			"XCUIElementTypeLink", "XCUIElementTypeTextField", "XCUIElementTypeSecureTextField",
			"XCUIElementTypeTextView", "XCUIElementTypeSearchField", "XCUIElementTypeSwitch",
			"XCUIElementTypeSlider", "XCUIElementTypeCell", "XCUIElementTypePicker":
			if n.Type == kind && rect == area {
				matches++
				if n.Accessible == "true" && area.In(viewport) && len(n.Children) == 0 {
					window = viewport
				}
				return
			}
		}
		if !viewport.Empty() && n.Visible == "true" && len(n.Children) == 0 && rect.Overlaps(area) {
			// XCTest also lists background layout and scroll surfaces as
			// leaves. Only tolerate unnamed layout underneath the target.
			layout := n.Type == "XCUIElementTypeScrollView" || (n.Type == "XCUIElementTypeOther" && n.Accessible == "false")
			if matches > 0 || !layout || n.Name != "" || n.Label != "" || n.Value != "" {
				obstructed = true
			}
		}
		for i := range n.Children {
			visit(&n.Children[i], viewport, depth+1)
		}
	}
	visit(&root, image.Rectangle{}, 0)
	if matches != 1 || windows != 1 || obstructed {
		return image.Rectangle{}
	}
	return window
}
