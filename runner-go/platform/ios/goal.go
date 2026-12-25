package ios

import (
	"context"
	"encoding/xml"
	"errors"
	"huahuo.dev/harness/runner/protocol"
	"strings"
)

func (s *Session) GoalVersion(ctx context.Context) (string, error) {
	build, err := ReadInstalledBuild(ctx, s.device, s.appID)
	if err != nil || build == nil {
		return "", errors.New("无法核对已安装版本")
	}
	return build.Version + " (" + build.Build + ")", nil
}

func (s *Session) GoalFrame(ctx context.Context) ([]protocol.GoalControl, error) {
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return nil, ErrAppNotForeground
	}
	raw, err := s.HandoffSource(ctx)
	if err != nil {
		return nil, err
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return nil, ErrAppNotForeground
	}
	return goalControls(raw, s.appID)
}

func goalControls(raw, app string) ([]protocol.GoalControl, error) {
	var root docElement
	if len(raw) > 2<<20 || xml.Unmarshal([]byte(raw), &root) != nil {
		return nil, errDocument
	}
	if root.XMLName.Local == "AppiumAUT" && len(root.Children) == 1 {
		root = root.Children[0]
	}
	if root.Type != "XCUIElementTypeApplication" || root.Bundle != app || root.PID <= 0 {
		return nil, errDocument
	}
	items := []protocol.GoalControl{}
	var walk func(docElement, int)
	walk = func(n docElement, depth int) {
		if depth > 64 || n.Visible == "false" || n.Bundle != "" && n.Bundle != app || len(items) >= 100 {
			return
		}
		kind := strings.TrimPrefix(n.Type, "XCUIElementType")
		if kind == "Keyboard" || kind == "SecureTextField" || kind == "Alert" {
			return
		}
		label := first(n.Label, n.Name, n.Value)
		field := kind == "TextField" || kind == "TextView" || kind == "SearchField"
		if field {
			kind = "input"
			if n.Value != "" {
				label = n.Value
			}
		}
		tap := kind == "Button" || kind == "Link" || kind == "Cell" || kind == "Switch" || kind == "Other" && n.Accessible == "true"
		b, ok := n.bounds()
		if ok && n.Visible == "true" && (label != "" || field) && kind != "Application" && kind != "Window" && (n.Accessible == "true" || field || kind == "Button" || kind == "StaticText") {
			items = append(items, protocol.GoalControl{Label: label, Kind: kind, Tap: tap, Disabled: n.Enabled != "true", Bounds: [4]int{b.Min.X, b.Min.Y, b.Max.X, b.Max.Y}})
		}
		for _, child := range n.Children {
			walk(child, depth+1)
		}
	}
	walk(root, 0)
	if len(items) == 0 {
		return nil, errDocument
	}
	return items, nil
}

func (s *Session) GoalTap(ctx context.Context, c protocol.GoalControl) error {
	refs, err := s.FindAll(ctx, "accessibility id", c.Label)
	if err != nil || len(refs) != 1 {
		return errors.New("控件无法唯一定位")
	}
	return s.Tap(ctx, refs[0])
}

func (s *Session) GoalShot(ctx context.Context) (string, error) { return s.Screenshot(ctx) }
func (s *Session) GoalLaunch(ctx context.Context) error         { return s.Launch(ctx) }
func (s *Session) GoalApp() string                              { return s.appID }

func (s *Session) GoalType(ctx context.Context, c protocol.GoalControl, value string) error {
	if c.Kind != "input" || c.Label != "" {
		return errors.New("只支持空输入框")
	}
	refs, err := s.FindAll(ctx, "-ios predicate string", "type IN {'XCUIElementTypeTextField','XCUIElementTypeTextView','XCUIElementTypeSearchField'} AND visible == 1 AND enabled == 1")
	if err != nil || len(refs) != 1 {
		return errors.New("输入框不唯一")
	}
	ref := refs[0]
	text, err := s.Text(ctx, ref)
	if err != nil || text != "" {
		return errors.New("输入框已有内容")
	}
	return s.TypeText(ctx, ref, value)
}
