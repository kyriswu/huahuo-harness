package android

import "testing"

func TestRowTitleMustIdentifyOneVisibleControl(t *testing.T) {
	title := "Open file"
	row := Node{Text: "Open file\nBrowse the library", PackageName: "example.app", Visible: true, Enabled: true, Clickable: true}
	for _, tc := range []struct {
		name   string
		change func(*Node)
		want   bool
	}{
		{"complete first line", func(n *Node) {}, true},
		{"description", func(n *Node) { n.Text, n.Description = "", n.Text }, true},
		{"partial", func(n *Node) { n.Text = "Open files\nBrowse" }, false},
		{"space", func(n *Node) { n.Text = "Open file now" }, false},
		{"subtitle only", func(n *Node) { n.Text = "Browse\nOpen file" }, false},
		{"editable", func(n *Node) { n.Editable = true }, false},
		{"invisible", func(n *Node) { n.Visible = false }, false},
		{"disabled", func(n *Node) { n.Enabled = false }, false},
		{"other package", func(n *Node) { n.PackageName = "other.app" }, false},
		{"noninteractive", func(n *Node) { n.Clickable = false }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			n := row
			tc.change(&n)
			if (len(rowTitleMatches([]Node{n}, "example.app", title)) == 1) != tc.want {
				t.Fatal("unexpected resolution")
			}
		})
	}
	for _, variant := range []string{"Open file", "Open file\nAnother subtitle"} {
		other := row
		other.Text = variant
		if len(rowTitleMatches([]Node{row, other}, "example.app", title)) != 0 {
			t.Fatal("ambiguous title was accepted")
		}
	}
}
