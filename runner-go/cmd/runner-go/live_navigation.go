package main

import (
	"context"
	"slices"

	"huahuo.dev/harness/runner/platform/android"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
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
	elements, _, err := s.readAssertionFrame(ctx, android.Locator{Using: target.Using, Value: target.Value}, navigationDestination)
	return elements, err
}

func (s iosSession) ReadProofTarget(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	return s.readProofTarget(ctx, target, false)
}

func (s iosSession) ReadVisibleTarget(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	return s.readProofTarget(ctx, target, true)
}

func (s iosSession) readProofTarget(ctx context.Context, target protocol.Locator, verifyVisibility bool) ([]runner.Element, error) {
	elements, err := s.find(ctx, target, verifyVisibility)
	if err != nil || len(elements) != 0 {
		return elements, err
	}
	ref, label, err := s.Session.SelectedFlutterTab(ctx, target)
	if err != nil || ref == "" {
		return nil, mapIOSReadError(err)
	}
	return []runner.Element{{Ref: ref, Text: label, Visible: true}}, nil
}

func (s iosSession) ReadNavigationDestination(ctx context.Context, target protocol.Locator) ([]runner.Element, error) {
	elements, err := s.ReadProofTarget(ctx, target)
	if err != nil {
		return nil, err
	}
	verified := elements[:0]
	for _, el := range elements {
		if label, _, _, numbered := protocol.FlutterTabOrdinal(el.Text); numbered {
			ref, err := s.Session.SelectedFlutterTabRef(ctx, label)
			if err != nil {
				return nil, mapIOSReadError(err)
			}
			if ref == "" || el.Ref != ref {
				continue
			}
		}
		verified = append(verified, el)
	}
	elements = verified
	if !slices.ContainsFunc(elements, func(el runner.Element) bool {
		return protocol.LiveNavigationTabLabel(el.Text) || el.Text == "0"
	}) {
		return elements, err
	}
	refs, err := s.Session.UnselectedTabReferences(ctx)
	if err != nil {
		return nil, mapIOSReadError(err)
	}
	return slices.DeleteFunc(elements, func(el runner.Element) bool { return refs[el.Ref] }), nil
}
