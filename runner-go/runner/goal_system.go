package runner

import (
	"context"
	"errors"
	"huahuo.dev/harness/runner/protocol"
	"time"
)

type goalPermissionIOS interface {
	PermissionDialog(context.Context, string) (string, []string, error)
	ChoosePermission(context.Context, string, string, string) error
}

func (cp *GoalCheckpoint) resolvePermission(ctx context.Context, phone goalPhone, target protocol.GoalControl) (bool, error) {
	if cp.grant.ExpiresAt <= time.Now().UnixMilli() || cp.Media.PermissionUsed {
		return false, nil
	}
	kind := ""
	switch {
	case target.Role == "camera" && cp.grant.Camera:
		kind = "camera"
	case (target.Role == "dictate" || target.Role == "record") && cp.grant.Microphone:
		kind = "microphone"
	case target.Role == "picker" && cp.grant.FixtureTag != "":
		kind = "photos"
	}
	if kind == "" || cp.grant.PermissionKind != kind {
		return false, nil
	}
	choice := cp.grant.PermissionChoice
	if choice != "allowOnce" && choice != "whileUsing" && choice != "deny" && choice != "allow" {
		return false, nil
	}
	var title string
	var buttons []string
	var err error
	var choose func(string) error
	if driver, ok := phone.(permissionSession); ok {
		title, buttons, err = driver.PermissionDialog(ctx, phone.GoalApp(), "")
		choose = func(label string) error { return driver.ChoosePermission(ctx, phone.GoalApp(), title, label, "") }
	} else if driver, ok := phone.(goalPermissionIOS); ok {
		title, buttons, err = driver.PermissionDialog(ctx, phone.GoalApp())
		choose = func(label string) error { return driver.ChoosePermission(ctx, phone.GoalApp(), title, label) }
	} else {
		return false, nil
	}
	if err != nil || title == "" {
		return false, err
	}
	match, conflict := permissionTextMatches(title, kind)
	label := localPermissionButton(buttons, choice)
	if !match || conflict || label == "" || unsafePermissionButton.MatchString(label) {
		return false, errors.New("未核实权限弹窗和授权范围")
	}
	cp.Media.PermissionUsed = true
	if err = choose(label); err != nil {
		return false, err
	}
	cp.Receipt.Event = "permissionHandled"
	if choice == "deny" {
		cp.Receipt.Event = "permissionDenied"
	}
	return true, nil
}
