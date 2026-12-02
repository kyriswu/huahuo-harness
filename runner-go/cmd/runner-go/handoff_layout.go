package main

import (
	"context"
	"encoding/xml"
	"image"
	"io"
	"regexp"
	"strings"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/runner"
)

// Marks are local to the run. Form contents and changing counters cannot
// establish a new page. They must never appear in the operator report.
var flutterTabSuffix = regexp.MustCompile(`^([^\n]+)\n第 [0-9]+ 个标签，共 [0-9]+ 个$`)

func (s *androidSession) HandoffLayout(ctx context.Context, approved []string, salt string) (*runner.HandoffLayout, error) {
	nodes, err := s.Session.Hierarchy(ctx, s.appID)
	if err != nil {
		return nil, mapAndroidReadError(err)
	}
	if android.HasAppDialog(nodes, s.appID) {
		return nil, nil
	}
	return androidHandoffLayout(nodes, s.appID, approved, salt), nil
}

func androidHandoffLayout(nodes []android.Node, app string, approved []string, salt string) *runner.HandoffLayout {
	layout := &runner.HandoffLayout{}
	form := make([]bool, len(nodes))
	hasChild := make([]bool, len(nodes))
	for i, n := range nodes {
		if n.Visible && n.Parent >= 0 && n.Parent < i {
			hasChild[n.Parent] = true
		}
	}
	for i, n := range nodes {
		if !n.Visible {
			continue
		}
		if n.PackageName != app || strings.HasSuffix(n.ResourceID, "/parentPanel") {
			return nil
		}
		layout.Public.Width = max(layout.Public.Width, n.Bounds.Right)
		layout.Public.Height = max(layout.Public.Height, n.Bounds.Bottom)
		form[i] = n.Password || n.Editable || strings.HasSuffix(n.ClassName, "EditText") || n.Parent >= 0 && n.Parent < i && form[n.Parent]
		if form[i] {
			layout.InProgress = true
			continue
		}
		label := strings.TrimSpace(n.Description)
		if label == "" {
			label = strings.TrimSpace(n.Text)
		}
		layout.Loading = layout.Loading || n.ClassName == "android.widget.ProgressBar" || loadingLabel(label)
		tab := flutterTabSuffix.FindStringSubmatch(label)
		if len(tab) > 0 {
			label = tab[1]
		}
		layout.Mark(salt, n.ClassName, n.ResourceID)
		layout.Mark(salt, n.ClassName, label)
		// A mixed page is normally unsuitable for a screenshot. An isolated
		// leaf tab with a known static name can be shown with all else masked.
		if len(tab) == 0 || hasChild[i] || n.Text != "" && n.Text != label {
			continue
		}
		known := runner.PublicHandoffLabel(label, approved) || app == "com.hangzhouchuda.huahuoai" && (label == "我的资产" || label == "今日推送")
		if !known {
			continue
		}
		b := image.Rect(n.Bounds.Left, n.Bounds.Top, n.Bounds.Right, n.Bounds.Bottom)
		isolated := true
		for k, v := range nodes {
			if k != i && v.Visible && !hasChild[k] && b.Overlaps(image.Rect(v.Bounds.Left, v.Bounds.Top, v.Bounds.Right, v.Bounds.Bottom)) {
				isolated = false
				break
			}
		}
		if isolated {
			layout.Public.Labels = append(layout.Public.Labels, runner.HandoffPageLabel{Text: label, Bounds: b})
		}
	}
	if page := publicAndroidPage(nodes, app, approved); page != nil {
		layout.Public = *page
	}
	if layout.InProgress {
		layout.Public.Labels = nil
	}
	return layout
}

func (s iosSession) HandoffLayout(ctx context.Context, approved []string, salt string) (*runner.HandoffLayout, error) {
	if a, err := s.CurrentAlert(ctx); err != nil || a != nil {
		return nil, err
	}
	tree, err := s.Session.HandoffSource(ctx)
	if err != nil {
		return nil, mapIOSError(err)
	}
	if a, err := s.CurrentAlert(ctx); err != nil || a != nil {
		return nil, err
	}
	return iosHandoffLayout(tree, approved, salt), nil
}

func loadingLabel(value string) bool {
	switch strings.ToLower(strings.TrimRight(value, ".… ")) {
	case "正在加载", "加载中", "loading":
		return true
	}
	return false
}

func iosHandoffLayout(tree string, approved []string, salt string) *runner.HandoffLayout {
	if len(tree) == 0 || len(tree) > 2<<20 {
		return nil
	}
	s := &runner.HandoffLayout{}
	dec := xml.NewDecoder(strings.NewReader(tree))
	depth, hidden, apps, nodes := 0, 0, 0, 0
	for {
		t, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil
		}
		switch el := t.(type) {
		case xml.StartElement:
			depth++
			nodes++
			if nodes > 12000 || depth > 96 {
				return nil
			}
			if hidden != 0 || depth == 1 && el.Name.Local == "AppiumAUT" {
				continue
			}
			var visible, kind, label string
			for _, a := range el.Attr {
				switch a.Name.Local {
				case "visible":
					visible = a.Value
				case "type":
					kind = a.Value
				case "label":
					label = a.Value
				}
			}
			if visible == "false" {
				hidden = depth
				continue
			}
			if visible != "true" || kind != el.Name.Local {
				return nil
			}
			if strings.HasSuffix(kind, "Application") {
				apps++
				if depth > 2 {
					return nil
				}
				continue
			}
			if strings.HasSuffix(kind, "TextField") || strings.HasSuffix(kind, "TextView") || strings.HasSuffix(kind, "Keyboard") {
				s.InProgress = true
				hidden = depth
				continue
			}
			s.Loading = s.Loading || kind == "XCUIElementTypeActivityIndicator" || loadingLabel(label)
			s.Mark(salt, kind, label)
		case xml.EndElement:
			if hidden == depth {
				hidden = 0
			}
			depth--
		case xml.Directive:
			return nil
		}
	}
	if depth != 0 || apps != 1 {
		return nil
	}
	if page := publicIOSPage(tree, approved); page != nil {
		s.Public = *page
	}
	return s
}
