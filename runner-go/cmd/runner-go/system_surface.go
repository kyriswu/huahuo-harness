package main

import (
	"context"
	"errors"

	"huahuo.dev/harness/runner/platform/android"
)

func (s *androidSession) PermissionDialog(ctx context.Context, appID, accuracy string) (string, []string, error) {
	if appID != s.appID {
		return "", nil, android.ErrForeground
	}
	text, labels, err := s.Session.PermissionDialog(ctx, appID, accuracy)
	return text, labels, mapAndroidReadError(err)
}
func (s *androidSession) ChoosePermission(ctx context.Context, appID, expectedText, label, accuracy string) error {
	if appID != s.appID {
		return android.ErrForeground
	}
	return mapAndroidError(s.Session.ChoosePermission(ctx, appID, expectedText, label, accuracy))
}
func (s *androidSession) PermissionScreenshot(ctx context.Context, appID, expectedText string) ([]byte, error) {
	if appID != s.appID {
		return nil, android.ErrForeground
	}
	data, err := s.Session.PermissionScreenshot(ctx, appID, expectedText)
	return data, mapAndroidReadError(err)
}
func (s *androidSession) PickerItems(ctx context.Context, appID, kind, label string) (bool, int, error) {
	if appID != s.appID {
		return false, 0, android.ErrForeground
	}
	visible, count, err := s.Session.PickerItems(ctx, appID, kind, label)
	return visible, count, mapAndroidReadError(err)
}
func (s *androidSession) ChoosePickerItem(ctx context.Context, appID, kind, label string) error {
	if appID != s.appID {
		return android.ErrForeground
	}
	return mapAndroidError(s.Session.ChoosePickerItem(ctx, appID, kind, label))
}
func (s iosSession) DeclinePaste(ctx context.Context, appID, expected, label string) (bool, error) {
	acted, err := s.Session.DeclinePaste(ctx, appID, expected, label)
	return acted, mapIOSError(err)
}
func (s iosSession) PermissionDialog(ctx context.Context, appID, accuracy string) (string, []string, error) {
	text, labels, err := s.Session.PermissionDialog(ctx, appID)
	// This driver has no native location-accuracy evidence.
	if accuracy != "" {
		labels = nil
	}
	return text, labels, mapIOSReadError(err)
}
func (s iosSession) ChoosePermission(ctx context.Context, appID, expectedText, label, accuracy string) error {
	if accuracy != "" {
		return errors.New("cannot verify location precision on this device")
	}
	return mapIOSError(s.Session.ChoosePermission(ctx, appID, expectedText, label))
}
func (s iosSession) PermissionScreenshot(ctx context.Context, appID, expectedText string) ([]byte, error) {
	data, err := s.Session.PermissionScreenshot(ctx, appID, expectedText)
	return data, mapIOSReadError(err)
}
func (s iosSession) PickerItems(ctx context.Context, appID, kind, label string) (bool, int, error) {
	visible, count, err := s.Session.PickerItems(ctx, appID, kind, label)
	return visible, count, mapIOSReadError(err)
}
func (s iosSession) ChoosePickerItem(ctx context.Context, appID, kind, label string) error {
	return mapIOSError(s.Session.ChoosePickerItem(ctx, appID, kind, label))
}
