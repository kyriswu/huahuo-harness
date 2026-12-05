package android

import (
	"strings"

	"huahuo.dev/harness/runner/protocol"
)

// Used only by the local recovery path. TapTarget resolves it against the
// latest app hierarchy again before using the chosen native tab's bounds.
const NativeTabLocator = "harness-native-tab"

func NativeNavigationTabs(nodes []Node, app string) map[string]Node {
	tabs, _ := navigationTabs(nodes, app)
	return tabs
}

func navigationTabs(nodes []Node, app string) (map[string]Node, string) {
	if HasAppDialog(nodes, app) {
		return nil, ""
	}
	bar := -1
	for i, n := range nodes {
		if !n.Visible {
			continue
		}
		if n.PackageName != app || n.Password || n.Editable || strings.HasSuffix(n.ClassName, "EditText") ||
			n.ClassName == "android.webkit.WebView" || strings.HasSuffix(n.ResourceID, "/parentPanel") {
			return nil, ""
		}
		if n.ClassName == "android.widget.TabWidget" {
			if bar != -1 || !n.Enabled {
				return nil, ""
			}
			bar = i
		}
	}
	if bar < 0 {
		return numberedTabs(nodes)
	}
	tabs := map[string]Node{}
	seen := map[string]bool{}
	for i, n := range nodes {
		if !n.Visible || n.Parent != bar {
			continue
		}
		label := n.Description
		if label == "" {
			label = n.Text
		}
		if !protocol.LiveNavigationTabLabel(label) || n.Text != "" && n.Text != label {
			continue
		}
		if seen[label] {
			delete(tabs, label)
			continue
		}
		seen[label] = true
		switch n.ClassName {
		case "android.widget.Button", "android.widget.TextView", "android.widget.LinearLayout", "android.widget.FrameLayout":
			if n.AvailableTab && n.Clickable && !n.Checkable && nativeTabUncovered(nodes, i) {
				tabs[label] = n
			}
		}
	}
	return tabs, ""
}

// Some Flutter trees have no TabWidget. Require one complete sibling group
// with the same total, distinct labels and indices, and one selected control.
func numberedTabs(nodes []Node) (map[string]Node, string) {
	tabs := map[string]Node{}
	seen := map[string]bool{}
	indices := map[int]bool{}
	parent, total, selected := -1, 0, ""
	for i, n := range nodes {
		if !n.Visible {
			continue
		}
		label, index, count, ok := protocol.FlutterTabOrdinal(n.Description)
		if !ok {
			continue
		}
		if n.Parent < 0 || n.Parent >= i || !nodes[n.Parent].Enabled ||
			count < 2 || count > 12 || index > count || total != 0 && (parent != n.Parent || total != count) ||
			indices[index] || seen[label] || n.Checkable || n.Scrollable ||
			n.ClassName != "android.view.View" && n.ClassName != "android.widget.Button" ||
			n.Text != "" && n.Text != label && n.Text != n.Description || !nativeTabUncovered(nodes, i) {
			return nil, ""
		}
		indices[index], seen[label] = true, true
		parent, total = n.Parent, count
		if n.selectedTab {
			if selected != "" {
				return nil, ""
			}
			selected = label
		} else if !n.AvailableTab || !n.Clickable {
			return nil, ""
		} else if protocol.LiveNavigationTabLabel(label) {
			tabs[label] = n
		}
	}
	if selected == "" || len(indices) != total {
		return nil, ""
	}
	return tabs, selected
}

// Called only by assertion reads after an exact locator returned no matches.
// An unselected entrance, ambiguous plain text, or a custom locator cannot
// establish this fallback.
func SelectedFlutterTabCaption(nodes []Node, app string, locator Locator) string {
	label, unique := exactLabelXPath(locator)
	if !unique {
		label = ""
	}
	if locator.Using == "-android uiautomator" {
		label = exactDualLabel(locator.Value)
	}
	if !protocol.LiveNavigationTabLabel(label) {
		return ""
	}
	for _, n := range nodes {
		if hasLabel(n, label) {
			return ""
		}
	}
	_, selected := navigationTabs(nodes, app)
	if selected == label {
		return label
	}
	return ""
}

// The native Android input path taps the node center. A second surface at
// that point must not substitute its own action for the reviewed tab.
func nativeTabUncovered(nodes []Node, tab int) bool {
	bounds := nodes[tab].Bounds
	x := bounds.Left + (bounds.Right-bounds.Left)/2
	y := bounds.Top + (bounds.Bottom-bounds.Top)/2
	ancestor := func(parent, child int) bool {
		for p := nodes[child].Parent; p >= 0 && p < child; p = nodes[child].Parent {
			if p == parent {
				return true
			}
			child = p
		}
		return false
	}
	for i, node := range nodes {
		b := node.Bounds
		if !node.Visible || x < b.Left || x >= b.Right || y < b.Top || y >= b.Bottom || i == tab || ancestor(i, tab) {
			continue
		}
		if ancestor(tab, i) && !node.Clickable && !node.Checkable && !node.Scrollable && !node.Editable {
			continue
		}
		return false
	}
	return true
}

// Match and the role proof refer to the same hierarchy. A label under an
// unselected tab is part of its control, unlike a heading elsewhere.
func ExcludeUnselectedTabs(nodes []Node, app string, matches []Node) []Node {
	tabs := NativeNavigationTabs(nodes, app)
	if len(tabs) == 0 {
		return matches
	}
	remaining := make([]Node, 0, len(matches))
	for _, matched := range matches {
		isTab := false
		for _, label := range []string{matched.Text, matched.Description} {
			if caption, _, _, ok := protocol.FlutterTabOrdinal(label); ok {
				label = caption
			}
			tab, ok := tabs[label]
			if !ok {
				continue
			}
			n := matched
			for {
				if n == tab {
					isTab = true
					break
				}
				if n.Parent < 0 || n.Parent >= len(nodes) {
					break
				}
				parent := nodes[n.Parent]
				if parent.Parent >= n.Parent {
					break
				}
				n = parent
			}
			if isTab {
				break
			}
		}
		if !isTab {
			remaining = append(remaining, matched)
		}
	}
	return remaining
}
