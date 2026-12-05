package android

import (
	"context"
	"errors"
	"slices"
	"strings"
)

const miuiController = "com.lbe.security.miui"

type Dialog struct {
	Owner   string
	Text    string
	Buttons []Node
	Passive bool
	nodes   []Node
	root    int
}

// ADB and UiAutomator2 expose different fields. Package, text and bounds
// must identify one visible node on this snapshot before checking its ancestry.
func (d *Dialog) Contains(target Node) bool {
	if !target.Visible || target.Bounds.Right <= target.Bounds.Left || target.Bounds.Bottom <= target.Bounds.Top {
		return false
	}
	match := -1
	for i, n := range d.nodes {
		if n.Visible && n.PackageName == d.Owner && n.PackageName == target.PackageName && n.Text == target.Text && n.Bounds == target.Bounds {
			if match >= 0 {
				return false
			}
			match = i
		}
	}
	if match >= 0 && d.Owner == miuiController {
		n := d.nodes[match]
		if n.ResourceID != miuiController+":id/alertTitle" && !slices.Contains(d.Buttons, n) {
			return false
		}
	} else if match >= 0 && PermissionController(d.Owner) {
		id, ok := strings.CutPrefix(d.nodes[match].ResourceID, d.Owner+":id/")
		return ok && (id == "permission_message" || permissionButton(id))
	}
	for i := match; i >= 0; {
		if i == d.root {
			return true
		}
		parent := d.nodes[i].Parent
		if parent >= i {
			break
		}
		i = parent
	}
	return false
}

func PermissionController(app string) bool {
	switch app {
	case "com.android.permissioncontroller", "com.google.android.permissioncontroller", "com.android.packageinstaller", "com.google.android.packageinstaller", miuiController:
		return true
	}
	return false
}

func permissionButton(id string) bool {
	return slices.Contains([]string{"permission_allow_button", "permission_allow_always_button", "permission_allow_foreground_only_button", "permission_allow_one_time_button", "permission_deny_button", "permission_deny_dont_ask_again_button", "permission_allow_selected_button", "permission_allow_all_button"}, id)
}

// HasAppDialog checks an already scoped hierarchy without issuing another device read.
func HasAppDialog(nodes []Node, owner string) bool { return readDialog(nodes, owner) != nil }

func readDialog(nodes []Node, owner string) *Dialog {
	if owner == miuiController {
		return readMiuiPermission(nodes)
	}
	permission := PermissionController(owner)
	dialog := &Dialog{Owner: owner}
	inside := func(i int, id string) bool {
		for j := nodes[i].Parent; j >= 0 && j < i; j = nodes[j].Parent {
			if nodes[j].PackageName == owner && nodes[j].ResourceID == id {
				return true
			}
			i = j
		}
		return false
	}
	root := -1
	if !permission {
		for i, n := range nodes {
			if n.PackageName == owner && n.Visible && n.ResourceID == "android:id/parentPanel" {
				if root >= 0 {
					return nil
				}
				root = i
			}
		}
		if root < 0 {
			return nil
		}
	}
	var title, message string
	var otherChoices []string
	for i, n := range nodes {
		if n.PackageName != owner || !n.Visible || n.Text == "" {
			continue
		}
		if permission {
			id, ok := strings.CutPrefix(n.ResourceID, owner+":id/")
			if !ok {
				continue
			}
			if id == "permission_message" {
				if message != "" {
					return nil
				}
				message = n.Text
			}
			if permissionButton(id) && n.Enabled && n.Clickable {
				dialog.Buttons = append(dialog.Buttons, n)
			}
		} else if inside(i, "android:id/parentPanel") {
			switch n.ResourceID {
			case "android:id/alertTitle":
				if inside(i, "android:id/topPanel") {
					if title != "" {
						return nil
					}
					title = n.Text
				}
			case "android:id/message":
				if inside(i, "android:id/contentPanel") {
					if message != "" {
						return nil
					}
					message = n.Text
				}
			case "android:id/button1", "android:id/button2", "android:id/button3":
				if !inside(i, "android:id/buttonPanel") || n.ClassName != "android.widget.Button" || !n.Enabled || !n.Clickable {
					continue
				}
				if slices.Contains([]string{"关闭", "取消", "稍后", "稍后再说", "以后再说", "close", "cancel", "not now", "dismiss"}, strings.ToLower(n.Text)) {
					dialog.Buttons = append(dialog.Buttons, n)
				} else {
					// Visible choices are evidence even when recovery cannot press them.
					otherChoices = append(otherChoices, n.Text)
				}
			}
		}
	}
	dialog.Passive = !permission && len(otherChoices) == 0 && len(dialog.Buttons) == 0
	dialog.Text = strings.TrimSpace(strings.Join(append([]string{title, message}, otherChoices...), "\n"))
	if !permission && dialog.Text == "" {
		return nil
	}
	dialog.nodes, dialog.root = nodes, root
	return dialog
}

// State markers share one foreground hierarchy. No raw tree is retained.
func (s *Session) StateMarkerFrame(ctx context.Context, app string, locators []Locator) ([][]Node, error) {
	nodes, err := s.Hierarchy(ctx, app)
	if err != nil || readDialog(nodes, app) != nil {
		return nil, err
	}
	result := make([][]Node, len(locators))
	for i, l := range locators {
		result[i], err = Match(nodes, app, l)
		if err != nil {
			return nil, err
		}
		if len(result[i]) == 0 {
			if label := SelectedFlutterTabCaption(nodes, app, l); label != "" {
				result[i] = []Node{{Text: label, Visible: true}}
			}
		}
	}
	return result, nil
}

func (s *Session) CurrentDialog(ctx context.Context, app string, inspectApp bool) (*Dialog, error) {
	owner, err := s.Foreground(ctx)
	if errors.Is(err, ErrForeground) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !PermissionController(owner) && (owner != app || !inspectApp) {
		return nil, nil
	}
	nodes, err := s.Hierarchy(ctx, owner)
	if err != nil {
		return nil, err
	}
	dialog := readDialog(nodes, owner)
	if owner == miuiController && dialog == nil {
		// An unrecognized AuthManager layout still needs human handling. An
		// unrelated Security Center screen is outside the assigned request.
		owned, err := s.OwnsPermissionPrompt(ctx, app)
		if err != nil {
			return nil, err
		}
		if owned {
			return &Dialog{Owner: owner, root: -1}, nil
		}
	}
	return dialog, nil
}

// Only the resumed permission activity may attest which app requested it.
func (s *Session) OwnsPermissionPrompt(ctx context.Context, app string) (bool, error) {
	owner, err := s.Foreground(ctx)
	if err != nil || !PermissionController(owner) {
		return false, err
	}
	output, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "activities")
	if err != nil {
		return false, err
	}
	if owner == miuiController {
		frame, ok := resumedSurface(output, app, "permission")
		if !ok {
			return false, nil
		}
		return s.miuiPermissionAuthority(ctx, frame.activity)
	}
	ok := permissionLaunchedBy(string(output), owner, app)
	return ok, s.Verify(ctx)
}

func permissionLaunchedBy(dump, owner, app string) bool {
	if !validApp(app) || !PermissionController(owner) || readForeground([]byte(dump)) != owner {
		return false
	}
	inActivity := false
	for _, line := range strings.Split(dump, "\n") {
		line = strings.TrimSpace(line)
		if surfaceHistory.MatchString(line) {
			if inActivity {
				return false
			}
			inActivity = strings.Contains(line, " "+owner+"/")
			continue
		}
		if inActivity {
			for _, field := range strings.Fields(line) {
				if value, ok := strings.CutPrefix(field, "launchedFromPackage="); ok {
					return value == app
				}
			}
		}
	}
	return false
}
