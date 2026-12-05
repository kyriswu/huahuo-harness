package main

import (
	"context"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

func (s androidSession) ReadTapTarget(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	if title, _ := protocol.UniqueTapTitle(target, "text", "content-desc"); title != "" {
		target = protocol.Locator{Using: android.RowTitleLocator, Value: title}
	}
	return s.Find(ctx, target)
}

func (s iosSession) ReadTapTarget(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	query := iosTapTitleLocator(target)
	if query == target {
		return s.Find(ctx, target)
	}
	// This XPath verifies uniqueness, visibility and enabled state in the
	// same native snapshot. A plain tap needs the handle only.
	ref, err := s.FindUnique(ctx, query.Using, query.Value)
	if err != nil || ref == "" {
		return nil, mapIOSReadError(err)
	}
	return []runner.Element{{Ref: ref, Visible: true}}, nil
}

func iosTapTitleLocator(target protocol.Locator) protocol.Locator {
	_, lit := protocol.UniqueTapTitle(target, "label", "name", "value")
	if lit == "" {
		return target
	}
	// A native line break establishes a complete title. An ordinary space,
	// arbitrary prefix or a match in the subtitle cannot establish identity.
	exact := "@label=" + lit + " or @name=" + lit + " or @value=" + lit
	firstLine := "substring-before(translate(@label,'\r',''),'\n')=" + lit
	choices := "//*[" + exact + " or (@visible='true' and " + firstLine + ")]"
	row := "(self::XCUIElementTypeButton or self::XCUIElementTypeCell or self::XCUIElementTypeLink or self::XCUIElementTypeStaticText or self::XCUIElementTypeOther) and not(*)"
	// Count exact controls, even hidden ones, as the signed XPath does. A
	// second visible title also prevents dispatch (including disabled rows).
	query := choices + "[count(" + choices + ")=1][@visible='true' and @enabled='true'][" + exact + " or (" + row + ")]"
	return protocol.Locator{Using: "xpath", Value: query}
}
