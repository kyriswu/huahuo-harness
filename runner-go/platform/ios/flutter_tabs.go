package ios

import (
	"fmt"
	"regexp"
	"strings"

	"huahuo.dev/harness/runner/protocol"
)

type flutterTab struct {
	node, parent *docElement
	label        string
	index, total int
	selected     bool
}

func parseFlutterTab(n, parent *docElement) (flutterTab, bool) {
	label, index, total, ok := protocol.FlutterTabOrdinal(n.Label)
	if !ok || n.Label != n.Name || parent == nil {
		return flutterTab{}, false
	}
	return flutterTab{node: n, parent: parent, label: label, index: index, total: total}, true
}

// Flutter's iOS bridge exposes the selected tab as Other, while unselected
// siblings are StaticText repeating their full accessible name in value. Only
// treat this as navigation when the entire numbered group agrees.
func validFlutterGroup(group []flutterTab) bool {
	if len(group) < 2 || len(group) > 12 {
		return false
	}
	selected := 0
	labels := map[string]bool{}
	indices := map[int]bool{}
	for i := range group {
		t := &group[i]
		n := t.node
		if n.Enabled != "true" || n.Visible != "true" || n.Accessible != "true" || t.parent != group[0].parent || n.Name == "" || t.label == "" || labels[t.label] ||
			t.total != len(group) || t.index > t.total || indices[t.index] {
			return false
		}
		labels[t.label], indices[t.index] = true, true
		switch n.Type {
		case "XCUIElementTypeOther":
			if n.Selected == "false" || n.Value != "" && n.Value != "1" || n.Selected != "" && n.Selected != "true" {
				return false
			}
			t.selected = true
			selected++
		case "XCUIElementTypeStaticText":
			if n.Selected != "" && n.Selected != "false" || n.Value != n.Label || len(n.Children) != 0 {
				return false
			}
		default:
			return false
		}
	}
	return selected == 1
}

func (t flutterTab) locator() protocol.Locator {
	// The caller validates the short label. Keep the complete ordinal and
	// the observed role in the WDA lookup immediately preceding the tap/read.
	predicate := fmt.Sprintf("@visible='true' and @accessible='true' and @enabled='true' and @label='%s' and @name=@label", t.node.Label)
	if t.selected {
		predicate += " and (not(@value) or @value='' or @value='1') and not(@selected='false')"
		predicate += fmt.Sprintf(" and not(//*[@label='%s' or @name='%s' or @value='%s'])", t.label, t.label, t.label)
	} else {
		predicate += " and @value=@label and not(@selected='true')"
	}
	return protocol.Locator{Using: "xpath", Value: "//" + t.node.Type + "[" + predicate + "]"}
}

// Recognize only the compiler's public-text selector. When a signed case
// also excludes a visible page marker, WDA must evaluate that same guard
// against the refreshed frame along with the role-qualified selected tab.
var excludedPageMarker = regexp.MustCompile(`^\[not\(//\*\[@visible='true' and (?:\(@label='[^'\r\n]+' or @name='[^'\r\n]+' or @value='[^'\r\n]+'\)|contains\(@label,'[^'\r\n]+'\))\]\)\]$`)

func compiledTabProof(target protocol.Locator) (label, guard string) {
	const simplePrefix = "//*[@label='"
	const visiblePrefix = "//*[@visible='true' and (@label='"
	if target.Using != "xpath" {
		return "", ""
	}
	labelAndTail, simple := strings.CutPrefix(target.Value, simplePrefix)
	if !simple {
		var visible bool
		labelAndTail, visible = strings.CutPrefix(target.Value, visiblePrefix)
		if !visible {
			return "", ""
		}
	}
	label, _, found := strings.Cut(labelAndTail, "'")
	if !found || !protocol.LiveNavigationTabLabel(label) {
		return "", ""
	}
	fields := fmt.Sprintf("@label='%s' or @name='%s' or @value='%s'", label, label, label)
	base := "//*[" + fields + "]"
	if simple {
		if target.Value == base || target.Value == base+"[count("+base+")=1]" {
			return label, ""
		}
		return "", ""
	}
	guard, found = strings.CutPrefix(target.Value, "//*[@visible='true' and ("+fields+")]")
	if !found || guard != "" && !excludedPageMarker.MatchString(guard) {
		return "", ""
	}
	return label, guard
}
