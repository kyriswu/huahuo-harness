package android

import "strings"

// RowTitleLocator is produced locally for a verified tap. TapTarget runs the
// same match on a fresh hierarchy before dispatching its single input event.
const RowTitleLocator = "harness-row-title"

func rowTitleMatches(nodes []Node, app, title string) []Node {
	var found *Node
	for i := range nodes {
		n := &nodes[i]
		exact := hasLabel(*n, title)
		merged := false
		for _, field := range []string{n.Text, n.Description} {
			first, _, split := strings.Cut(field, "\n")
			if split && strings.TrimSuffix(first, "\r") == title {
				merged = true
			}
		}
		if !exact && !(merged && n.Visible) {
			continue
		}
		if found != nil {
			return nil
		}
		found = n
		if !exact && (!n.Clickable || n.Password || n.Editable || n.Scrollable || n.Checkable ||
			n.Text != "" && n.Description != "" && n.Text != n.Description && n.Text != title && n.Description != title) {
			return nil
		}
	}
	if found == nil || found.PackageName != app || !found.Visible || !found.Enabled {
		return nil
	}
	return []Node{*found}
}
