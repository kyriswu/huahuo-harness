package main

import (
	"context"
	"image"

	"huahuo.dev/harness/runner/runner"
)

func (s iosSession) DocumentViewport(ctx context.Context, start, end string) (runner.DocumentViewport, error) {
	if s.document == nil {
		return runner.DocumentViewport{}, runner.ErrUIUnavailable
	}
	f, err := s.document.Viewport(ctx, start, end)
	return runner.DocumentViewport{Area: f.Area, ScreenSize: f.ScreenSize, Identity: f.Identity, AtStart: f.AtStart, AtEnd: f.AtEnd}, mapIOSReadError(err)
}
func (s iosSession) ScrollDocument(ctx context.Context, area image.Rectangle, forward bool) error {
	if s.document == nil {
		return runner.ErrUIUnavailable
	}
	return mapIOSError(s.document.Scroll(ctx, area, forward))
}
