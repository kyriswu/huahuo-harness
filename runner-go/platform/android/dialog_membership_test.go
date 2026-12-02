package android

import "testing"

func TestDialogMembershipRequiresUniqueVisibleDescendant(t *testing.T) {
	app := "com.example.app"
	nodes := []Node{
		{PackageName: app, Visible: true, ResourceID: "android:id/parentPanel", Parent: -1},
		{PackageName: app, Visible: true, ResourceID: "android:id/topPanel", Parent: 0},
		{PackageName: app, Visible: true, ResourceID: "android:id/alertTitle", Text: "首页", Bounds: Bounds{0, 10, 20, 30}, Parent: 1},
		{PackageName: app, Visible: true, ResourceID: app + ":id/title", Text: "首页", Bounds: Bounds{0, 60, 20, 80}, Parent: -1},
	}
	d := readDialog(nodes, app)
	if d == nil || !d.Contains(nodes[2]) || d.Contains(nodes[3]) {
		t.Fatal("traversal confused page and dialog")
	}
	nodes[3].Bounds = nodes[2].Bounds
	if d.Contains(nodes[2]) {
		t.Fatal("indistinguishable overlapping nodes")
	}
}
