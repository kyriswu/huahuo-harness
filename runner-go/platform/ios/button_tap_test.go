package ios

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"net/http"
	"testing"
)

func TestButtonLocalPointIsScaledAndDispatchedOnlyOnce(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 600, 60))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(490, 15, 549, 44), image.NewUniform(color.Black), image.Point{}, draw.Src)
	var pngData bytes.Buffer
	if err := png.Encode(&pngData, img); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name       string
		move, fail bool
		calls      int
	}{
		{"offset from original element", false, false, 1},
		{"moved button", true, false, 0},
		{"uncertain acknowledgement", false, true, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls, rects := 0, 0
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
				var value any
				switch r.URL.Path {
				case "/session/fixture/elements":
					value = []map[string]string{{elementKey: "row"}}
				case "/session/fixture/wda/activeAppInfo":
					value = map[string]string{"bundleId": "test.app"}
				case "/session/fixture/alert/text":
					sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
					return
				case "/session/fixture/element/row/rect":
					rects++
					y := 80
					if tc.move && rects == 2 {
						y++
					}
					value = map[string]int{"x": 15, "y": y, "width": 300, "height": 31}
				case "/session/fixture/element/row/screenshot":
					value = base64.StdEncoding.EncodeToString(pngData.Bytes())
				case "/session/fixture/wda/element/row/tap":
					calls++
					var pt map[string]float64
					if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&pt) != nil || pt["x"] < 245 || pt["x"] > 275 || pt["y"] < 7 || pt["y"] > 22 {
						t.Fatalf("wrong element-local point %v", pt)
					}
					if tc.fail {
						sendWDA(w, 503, `{"value":{"error":"unknown error"}}`)
						return
					}
				default:
					t.Fatalf("unexpected or repeated input %s", r.URL.Path)
				}
				b, _ := json.Marshal(map[string]any{"value": value})
				sendWDA(w, 200, string(b))
			})
			s := Session{client: &http.Client{Transport: d.transport}, ID: "fixture", appID: "test.app", base: fixtureWDA}
			err := s.TapButton(t.Context(), "row")
			if (err != nil) != (tc.move || tc.fail) || calls != tc.calls {
				t.Fatalf("%d taps, err %v", calls, err)
			}
		})
	}
}

func TestOldPairedHelperDeclinesButtonCropBeforeDispatch(t *testing.T) {
	for method, route := range map[string]string{http.MethodGet: "/session/s/element/e/screenshot", http.MethodPost: "/session/s/wda/element/e/tap"} {
		c := memoryChannel()
		r, _ := http.NewRequestWithContext(t.Context(), method, "http://127.0.0.1:8100"+route, nil)
		if _, err := pairedWDARequest(t.Context(), c, r); !errors.Is(err, errButtonCropUnsupported) || len(c.commits) != 0 {
			t.Fatalf("unsupported route %s was queued: %v", route, err)
		}
	}
}
