package main

import (
	"context"
	"strconv"
	"strings"

	"huahuo.dev/harness/runner/protocol"
)

var cancellationLabels = []string{"已取消", "已取消选择", "文件选择已取消", "照片选择已取消", "Selection canceled", "Selection cancelled"}
var mismatchLabels = []string{"所选文件不符合要求", "文件不匹配", "照片不符合要求", "Wrong file selected", "File does not match"}

func pickerReturnLabel(label string) string {
	for _, v := range cancellationLabels {
		if strings.EqualFold(label, v) {
			return "cancelled"
		}
	}
	for _, v := range mismatchLabels {
		if strings.EqualFold(label, v) {
			return "mismatch"
		}
	}
	return ""
}

// Use a positive app-owned status, never an enabled Cancel button or the mere absence of a picker.
func (s *androidSession) PickerReturnStatus(ctx context.Context) (string, error) {
	nodes, err := s.Hierarchy(ctx, s.appID)
	if err != nil {
		return "", mapAndroidReadError(err)
	}
	signal := ""
	hasContent := false
	for _, n := range nodes {
		if !n.Visible {
			continue
		}
		if n.PackageName != s.appID {
			return "", nil
		}
		if n.Text != "" || n.Description != "" {
			hasContent = true
		}
		if n.Clickable || n.Editable || n.ClassName != "android.widget.TextView" {
			continue
		}
		if mark := pickerReturnLabel(n.Text); mark != "" {
			if signal != "" {
				return "", nil
			}
			signal = mark
		}
	}
	if signal == "" && hasContent {
		signal = "clear"
	}
	return signal, nil
}

var pickerReturnPredicate = func() string {
	var exact []string
	for _, labels := range [][]string{cancellationLabels, mismatchLabels} {
		for _, label := range labels {
			exact = append(exact, strconv.Quote(label))
		}
	}
	return "visible == 1 AND type == 'XCUIElementTypeStaticText' AND label IN[c] {" + strings.Join(exact, ",") + "}"
}()

func (s iosSession) PickerReturnStatus(ctx context.Context) (string, error) {
	elems, err := s.Find(ctx, protocol.Locator{Using: "-ios predicate string", Value: pickerReturnPredicate})
	if err != nil {
		return "", err
	}
	if len(elems) == 0 {
		if err := s.CheckReadablePage(ctx); err != nil {
			return "", err
		}
		return "clear", nil
	}
	if len(elems) != 1 {
		return "", nil
	}
	return pickerReturnLabel(elems[0].Text), nil
}
