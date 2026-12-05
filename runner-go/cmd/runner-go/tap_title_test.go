package main

import (
	"huahuo.dev/harness/runner/protocol"
	"os/exec"
	"strings"
	"testing"
)

func TestTapTitleRetainsSignedSelectorConstraints(t *testing.T) {
	base := "//*[@label='Open file' or @name='Open file' or @value='Open file']"
	full := base + "[count(" + base + ")=1]"
	for _, v := range []string{base, full + "[1]", full + "[not(//hidden)]", strings.Replace(full, "@name", "@value", 1)} {
		loc := protocol.Locator{Using: "xpath", Value: v}
		if iosTapTitleLocator(loc) != loc {
			t.Fatal("broadened custom selector")
		}
	}
	query := iosTapTitleLocator(protocol.Locator{Using: "xpath", Value: full}).Value
	if !strings.Contains(query, "substring-before(") || !strings.Contains(query, "count(") || !strings.Contains(query, "@enabled='true'") {
		t.Fatal("missing title/uniqueness guards")
	}
}

func TestIOSTapTitleMatchesUniqueVisibleRow(t *testing.T) {
	evaluator, err := exec.LookPath("xmllint")
	if err != nil {
		t.Skip("libxml XPath evaluator unavailable")
	}
	base := "//*[@label='Open file' or @name='Open file' or @value='Open file']"
	query := iosTapTitleLocator(protocol.Locator{Using: "xpath", Value: base + "[count(" + base + ")=1]"}).Value
	row := func(label string) string {
		return "<XCUIElementTypeStaticText visible='true' enabled='true' label='" + label + "'/>"
	}
	merged := row("Open file&#10;Choose a document")
	for _, tc := range []struct{ name, tree, want string }{
		{"exact", row("Open file"), "1"}, {"merged", merged, "1"},
		{"similar title", row("Open files&#10;Choose"), "0"}, {"space", row("Open file now"), "0"},
		{"subtitle", row("Choose&#10;Open file"), "0"}, {"duplicate", merged + merged, "0"},
		{"exact and merged", row("Open file") + merged, "0"},
		{"invisible", strings.Replace(merged, "visible='true'", "visible='false'", 1), "0"},
		{"disabled", strings.Replace(merged, "enabled='true'", "enabled='false'", 1), "0"},
		{"text field", strings.ReplaceAll(merged, "StaticText", "TextField"), "0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command(evaluator, "--nonet", "--xpath", "count("+query+")", "-")
			cmd.Stdin = strings.NewReader("<root>" + tc.tree + "</root>")
			out, err := cmd.CombinedOutput()
			if err != nil || strings.TrimSpace(string(out)) != tc.want {
				t.Fatalf("matches %q, error %v", out, err)
			}
		})
	}
}
