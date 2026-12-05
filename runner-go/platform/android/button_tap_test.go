package android

import (
	"bytes"
	"context"
	"image"
	"image/draw"
	"image/png"
	"strconv"
	"strings"
	"testing"
)

func TestVerifiedWideAndroidButtonUsesItsOwnVisibleContent(t *testing.T) {
	f := fixture{serial: testSerial, foreground: activities}
	im := image.NewRGBA(image.Rect(0, 0, 400, 600))
	draw.Draw(im, im.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(im, image.Rect(284, 87, 320, 103), image.Black, image.Point{}, draw.Src)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, im); err != nil {
		t.Fatal(err)
	}
	const xml = `<hierarchy><node class="android.widget.Button" package="` + appID + `" content-desc="Details" enabled="true" clickable="true" displayed="true" bounds="[12,80][372,112]"/></hierarchy>`
	d := f.driver()
	taps := 0
	d.options.Run = func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		cmd := strings.Join(args, " ")
		switch {
		case cmd == "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
			return []byte(xml), nil
		case cmd == "-t 41 exec-out screencap -p":
			return encoded.Bytes(), nil
		case strings.HasPrefix(cmd, "-t 41 shell input tap "):
			x, _ := strconv.Atoi(args[len(args)-2])
			y, _ := strconv.Atoi(args[len(args)-1])
			if !image.Pt(x, y).In(image.Rect(284, 87, 320, 103)) {
				t.Fatalf("missed right-aligned button, tap %d %d", x, y)
			}
			taps++
			return nil, nil
		}
		return f.run(ctx, limit, binary, args...)
	}
	s, err := d.Bind(t.Context(), service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.TapWithFocusReceipt(t.Context(), appID, Locator{"accessibility id", "Details"}, Locator{"text", "Destination"})
	if err != nil || taps != 1 {
		t.Fatalf("%d taps: %v", taps, err)
	}
}
