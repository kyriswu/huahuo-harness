package ios

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image/png"
	"math"
	"net/http"
	"slices"

	"huahuo.dev/harness/runner/internal/hitpoint"
)

// TapButton is used for ordinary taps with a separate postcondition. Only
// an enabled, labelled leaf button can opt into an element-local point.
func (s *Session) TapButton(ctx context.Context, ref string) error {
	if !resourcePattern.MatchString(ref) {
		return errors.New("invalid WDA element ID")
	}
	base := "/element/" + ref
	rect, err := documentGet[docGeometry](ctx, s, base+"/rect")
	if err != nil {
		return err
	}
	area := rect.rect()
	if !hitpoint.Wide(area.Size()) {
		return s.Tap(ctx, ref)
	}
	const wideButtons = "//XCUIElementTypeButton[not(*) and @visible='true' and @enabled='true' and normalize-space(@label)!='' and number(@height)>=8 and number(@width)>=6*number(@height)]"
	candidates, err := s.FindAll(ctx, "xpath", wideButtons)
	if err != nil {
		return err
	}
	if !slices.Contains(candidates, ref) {
		return s.Tap(ctx, ref)
	}
	app, err := s.Foreground(ctx)
	if err != nil {
		return err
	}
	if app != s.appID {
		return ErrAppNotForeground
	}
	raw, err := documentGet[string](ctx, s, base+"/screenshot")
	var cmd *CommandError
	if errors.Is(err, errButtonCropUnsupported) || errors.As(err, &cmd) && (cmd.Code == "unknown command" || cmd.Code == "unsupported operation" || cmd.Code == "unable to capture screen") {
		return s.Tap(ctx, ref)
	}
	if err != nil {
		return err
	}
	data, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || len(data) > screenshotLimit {
		return s.Tap(ctx, ref)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width > 8192 || cfg.Height > 512 || cfg.Width < area.Dx() || cfg.Height < area.Dy() ||
		math.Abs(float64(cfg.Height*area.Dx())/float64(cfg.Width)-float64(area.Dy())) > 1 {
		return s.Tap(ctx, ref)
	}
	im, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return s.Tap(ctx, ref)
	}
	point, ok := hitpoint.Content(im)
	if !ok {
		return s.Tap(ctx, ref)
	}
	now, err := documentGet[docGeometry](ctx, s, base+"/rect")
	if err != nil {
		return err
	}
	if now.rect() != area {
		return errors.New("button moved before tap")
	}
	alert, err := s.Alert(ctx)
	if err != nil {
		return err
	}
	if alert != nil {
		return errors.New("an alert covers the button")
	}
	app, err = s.Foreground(ctx)
	if err != nil {
		return err
	}
	if app != s.appID {
		return ErrAppNotForeground
	}
	_, err = s.command(ctx, http.MethodPost, "/wda/element/"+ref+"/tap", map[string]float64{
		"x": (float64(point.X) + 0.5) * float64(area.Dx()) / float64(cfg.Width),
		"y": (float64(point.Y) + 0.5) * float64(area.Dy()) / float64(cfg.Height),
	})
	return err // Dispatch may already have succeeded. Never issue a second tap.
}
