package ios

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"strings"

	"huahuo.dev/harness/runner/protocol"
)

// A glyph is advisory. This method has no input capability. Only a unique,
// small native button may contribute a coarse mask, never a screen image.
func (s *Session) GoalShape(ctx context.Context, c protocol.GoalControl) (string, error) {
	if !c.IconHint || c.Kind != "Button" || c.Tap || c.Disabled || c.Bounds[2]-c.Bounds[0] > 80 || c.Bounds[3]-c.Bounds[1] > 80 {
		return "", errGoalTarget
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return "", ErrAppNotForeground
	}
	refs, err := s.FindAll(ctx, "-ios predicate string", "type == 'XCUIElementTypeButton' AND visible == 1 AND enabled == 1 AND hittable == 1")
	if err != nil || len(refs) > 50 {
		return "", errGoalTarget
	}
	var match string
	for _, ref := range refs {
		bounds, err := s.goalBounds(ctx, ref)
		if err != nil {
			return "", err
		}
		if bounds != c.Bounds {
			continue
		}
		if match != "" {
			return "", errGoalTarget
		}
		match = ref
	}
	if match == "" {
		return "", errGoalTarget
	}
	if err := s.confirmGoalTarget(ctx, match, c); err != nil {
		return "", err
	}
	encoded, err := documentGet[string](ctx, s, "/element/"+match+"/screenshot")
	if err != nil || len(encoded) > 512<<10 {
		return "", errGoalTarget
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", errGoalTarget
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width > 320 || cfg.Height > 320 || cfg.Width < 12 || cfg.Height < 12 {
		return "", errGoalTarget
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return "", errGoalTarget
	}
	if err := s.confirmGoalTarget(ctx, match, c); err != nil {
		return "", err
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return "", ErrAppNotForeground
	}
	return glyphMask(img), nil
}

func glyphMask(img image.Image) string {
	b := img.Bounds()
	gray := func(x, y int) int { return int(color.GrayModel.Convert(img.At(x, y)).(color.Gray).Y) }
	background := (gray(b.Min.X, b.Min.Y) + gray(b.Max.X-1, b.Max.Y-1)) / 2
	var mask strings.Builder
	for row := 0; row < 12; row++ {
		for col := 0; col < 12; col++ {
			area := image.Rect(b.Min.X+col*b.Dx()/12, b.Min.Y+row*b.Dy()/12, b.Min.X+(col+1)*b.Dx()/12, b.Min.Y+(row+1)*b.Dy()/12)
			ink := 0
			for y := area.Min.Y; y < area.Max.Y; y++ {
				for x := area.Min.X; x < area.Max.X; x++ {
					diff := gray(x, y) - background
					if diff > 48 || diff < -48 {
						ink++
					}
				}
			}
			if ink*4 >= area.Dx()*area.Dy() {
				mask.WriteByte('#')
			} else {
				mask.WriteByte('.')
			}
		}
	}
	return mask.String()
}
