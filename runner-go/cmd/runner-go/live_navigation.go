package main

import (
	"context"
	"slices"

	"huahuo.dev/harness/runner/runner"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
)

func (s *androidSession) LiveNavigationTabs(ctx context.Context) (map[string]protocol.Locator, error) {
	nodes, err := s.Session.Hierarchy(ctx, s.appID)
	if err != nil {
		return nil, mapAndroidReadError(err)
	}
	tabs := map[string]protocol.Locator{}
	for label := range android.NativeNavigationTabs(nodes, s.appID) {
		tabs[label] = protocol.Locator{Using: android.NativeTabLocator, Value: label}
	}
	return tabs, nil
}

func (s iosSession) LiveNavigationTabs(ctx context.Context) (map[string]protocol.Locator, error) {
	tabs, err := s.Session.LiveNavigationTabs(ctx)
	return tabs, mapIOSReadError(err)
}

func (s *androidSession) ReadNavigationDestination(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	elements, _, err := s.readAssertionFrame(ctx, android.Locator{Using: target.Using, Value: target.Value}, true)
	return elements, err
}

func (s iosSession) ReadNavigationDestination(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	elements, err := s.Find(ctx, target)
	if err != nil || !slices.ContainsFunc(elements, func(el runner.Element) bool { return protocol.LiveNavigationTabLabel(el.Text) || el.Text == "0" }) {
		return elements, err
	}
	refs, err := s.Session.UnselectedTabReferences(ctx)
	if err != nil {
		return nil, mapIOSReadError(err)
	}
	return slices.DeleteFunc(elements, func(el runner.Element) bool { return refs[el.Ref] }), nil
}
