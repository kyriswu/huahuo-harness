package android

import (
	"context"
	"strings"
)

// On MIUI the framework controller delegates to the ROM's AuthManager. Its
// grant sheet exposes an alertTitle and direct native buttons without IDs.
func (s *Session) miuiPermissionAuthority(ctx context.Context, activity string) (bool, error) {
	location, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pm", "path", miuiController)
	if err != nil {
		return false, err
	}
	if !strings.Contains("\n"+strings.TrimSpace(string(location))+"\n", "\npackage:/system_ext/priv-app/AuthManager/AuthManager.apk\n") {
		return false, nil
	}
	resolved, err := s.command(ctx, smallLimit, commandTimeout, "shell", "cmd", "package", "resolve-activity", "--brief", "--user", "current", "-a", "android.content.pm.action.REQUEST_PERMISSIONS", "-p", miuiController)
	if err != nil {
		return false, err
	}
	lines := strings.Split(strings.TrimSpace(string(resolved)), "\n")
	return sameComponent(strings.TrimSpace(lines[len(lines)-1]), activity), nil
}

func readMiuiPermission(nodes []Node) *Dialog {
	root := -1
	for i, n := range nodes {
		if !n.Visible || n.PackageName != miuiController || n.ResourceID != miuiController+":id/dialog_root_view" || n.ClassName != "android.widget.FrameLayout" {
			continue
		}
		if root >= 0 {
			return nil
		}
		root = i
	}
	if root < 0 {
		return nil
	}
	d := &Dialog{Owner: miuiController, nodes: nodes, root: root}
	for _, n := range nodes {
		if n.Parent != root || !n.Visible {
			continue
		}
		if n.PackageName != miuiController {
			return nil
		}
		switch {
		case n.ResourceID == miuiController+":id/alertTitle" && n.ClassName == "android.widget.TextView":
			if d.Text != "" || n.Text == "" {
				return nil
			}
			d.Text = n.Text
		case n.ResourceID == "" && n.ClassName == "android.widget.Button" && n.Enabled && n.Clickable && n.Text != "":
			d.Buttons = append(d.Buttons, n)
		default:
			return nil
		}
	}
	if d.Text == "" || len(d.Buttons) == 0 {
		return nil
	}
	return d
}
