package android

import (
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestNativeDialogChoicesRemainVisibleWithoutBecomingAutomaticActions(t *testing.T) {
	for _, tc := range []struct{ title, choice, kind string }{
		{"下一步", "继续", ""},
		{"请完成人脸验证", "继续", "biometric"},
		{"使用相机", "允许", "permission"},
		{"你的权益", "开通会员", "membership"},
	} {
		t.Run(tc.title, func(t *testing.T) {
			nodes := []Node{
				{ResourceID: "android:id/parentPanel", Parent: -1},
				{ResourceID: "android:id/topPanel", Parent: 0},
				{ResourceID: "android:id/alertTitle", Parent: 1, Text: tc.title},
				{ResourceID: "android:id/buttonPanel", Parent: 0},
				{ResourceID: "android:id/button1", Parent: 3, ClassName: "android.widget.Button", Text: tc.choice, Enabled: true, Clickable: true},
			}
			for i := range nodes {
				nodes[i].PackageName, nodes[i].Visible = "com.example.test", true
			}
			d := readDialog(nodes, "com.example.test")
			if d == nil || d.Passive || len(d.Buttons) != 0 || !strings.Contains(d.Text, tc.choice) || protocol.HumanPromptKind("", d.Text, nil) != tc.kind {
				t.Fatalf("visible dialog choices: %+v", d)
			}
			d = readDialog(nodes[:3], "com.example.test")
			if d == nil || !d.Passive || len(d.Buttons) != 0 {
				t.Fatalf("read-only panel: %+v", d)
			}
			if d = readDialog(nodes[1:], "com.example.test"); d != nil {
				t.Fatalf("ordinary view matched as dialog: %+v", d)
			}
		})
	}
}
