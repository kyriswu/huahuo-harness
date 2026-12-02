package runner

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"slices"
	"testing"
)

// A tiny scrollable document with fixed chrome on all four sides.
type scrollDocumentPhone struct {
	simulatedSession
	area        image.Rectangle
	pos, last   int
	stride      int
	noisy       bool
	foreground  string
	identity    string
	displaySize image.Point
	scrolls     []bool
	taps        int
	afterScroll func(*scrollDocumentPhone, bool)
	cache       map[int][]byte
}

func testDocument(last int) *scrollDocumentPhone {
	return &scrollDocumentPhone{area: image.Rect(5, 6, 85, 66), last: last, stride: 34, foreground: fixtureApp,
		identity: "public-policy", displaySize: image.Pt(90, 72), cache: map[int][]byte{}}
}

func (s *scrollDocumentPhone) Foreground(context.Context) (string, error) { return s.foreground, nil }
func (s *scrollDocumentPhone) Tap(context.Context, string) error          { s.taps++; return nil }
func (s *scrollDocumentPhone) DocumentViewport(context.Context, string, string) (DocumentViewport, error) {
	return DocumentViewport{Area: s.area, ScreenSize: s.displaySize, Identity: s.identity, AtStart: s.pos == 0, AtEnd: s.pos == s.last}, nil
}

func (s *scrollDocumentPhone) ScrollDocument(_ context.Context, _ image.Rectangle, forward bool) error {
	s.scrolls = append(s.scrolls, forward)
	if forward {
		s.pos = min(s.last, s.pos+s.stride)
	} else {
		s.pos = max(0, s.pos-s.stride)
	}
	if s.afterScroll != nil {
		s.afterScroll(s, forward)
	}
	return nil
}

func documentPixel(x, y int) color.NRGBA {
	return color.NRGBA{R: uint8(x*3 + y), G: uint8(y*31 + x/5), B: uint8(y>>5 + x), A: 255}
}

func (s *scrollDocumentPhone) Screenshot(context.Context) ([]byte, error) {
	if b := s.cache[s.pos]; b != nil {
		return b, nil
	}
	img := image.NewNRGBA(image.Rect(0, 0, s.area.Max.X+5, s.area.Max.Y+6))
	for y := range s.area.Dy() {
		for x := range s.area.Dx() {
			c := documentPixel(x, s.pos+y)
			if s.noisy {
				n := uint32(x+(s.pos+y)*s.area.Dx()) + 1
				n = (n ^ (n >> 16)) * 0x85ebca6b
				n = (n ^ (n >> 13)) * 0xc2b2ae35
				n ^= n >> 16
				c = color.NRGBA{R: uint8(n), G: uint8(n >> 8), B: uint8(n >> 16), A: 255}
			}
			img.SetNRGBA(s.area.Min.X+x, s.area.Min.Y+y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	s.cache[s.pos] = buf.Bytes()
	return buf.Bytes(), nil
}

func TestCaptureDocumentJoinsOnlyVerifiedPixelsAndRestoresTheOriginalPosition(t *testing.T) {
	for _, end := range []int{0, 23, 103, 141} {
		s := testDocument(end)
		original, _ := s.Screenshot(t.Context())
		got, ok := captureDocument(t.Context(), s, fixtureApp, "首段", "末段", original)
		if !ok || s.pos != 0 || s.taps != 0 || (end == 0 && len(s.scrolls) != 0) {
			t.Fatalf("end %d complete=%v pos=%d scrolls=%v taps=%d", end, ok, s.pos, s.scrolls, s.taps)
		}
		img, err := png.Decode(bytes.NewReader(got))
		if err != nil || img.Bounds() != image.Rect(0, 0, s.area.Dx(), end+s.area.Dy()) {
			t.Fatalf("end %d: wrong dimensions/PNG: %v", end, err)
		}
		for y := range img.Bounds().Dy() {
			for x := range img.Bounds().Dx() {
				if color.NRGBAModel.Convert(img.At(x, y)) != documentPixel(x, y) {
					t.Fatalf("gap, overlap or system chrome in document at (%d,%d)", x, y)
				}
			}
		}
	}
}

func TestDocumentFailureKeepsOriginalScreenshot(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(*scrollDocumentPhone)
		want    []bool
	}{
		{"foreign foreground", func(s *scrollDocumentPhone) { s.foreground = "other.app" }, nil},
		{"missing starting anchor", func(s *scrollDocumentPhone) { s.pos = 4 }, nil},
		{"screen size does not match", func(s *scrollDocumentPhone) { s.displaySize = image.Pt(45, 36) }, nil},
		{"no progress", func(s *scrollDocumentPhone) { s.afterScroll = func(s *scrollDocumentPhone, _ bool) { s.pos = 0 } }, []bool{true}},
		{"app switched", func(s *scrollDocumentPhone) {
			s.afterScroll = func(s *scrollDocumentPhone, _ bool) { s.foreground = "other.app" }
		}, []bool{true}},
		{"document changed", func(s *scrollDocumentPhone) {
			s.afterScroll = func(s *scrollDocumentPhone, _ bool) { s.identity = "another-document" }
		}, []bool{true}},
		{"manual page jump", func(s *scrollDocumentPhone) { s.afterScroll = func(s *scrollDocumentPhone, _ bool) { s.pos = 100 } }, []bool{true}},
		{"over frame budget", func(s *scrollDocumentPhone) { s.last = 450 }, append(slices.Repeat([]bool{true}, documentFrameLimit-1), slices.Repeat([]bool{false}, documentFrameLimit-1)...)},
	}
	for _, item := range tests {
		t.Run(item.name, func(t *testing.T) {
			s := testDocument(100)
			item.prepare(s)
			original, _ := s.Screenshot(t.Context())
			got, ok := captureDocument(t.Context(), s, fixtureApp, "开始", "结束", original)
			if ok || !bytes.Equal(got, original) || !slices.Equal(s.scrolls, item.want) || s.taps != 0 {
				t.Fatalf("complete=%v original=%v scrolls=%v taps=%d", ok, bytes.Equal(got, original), s.scrolls, s.taps)
			}
			if item.name == "over frame budget" && s.pos != 0 {
				t.Fatal("budget exhausted without restoration")
			}
		})
	}
}

func TestDocumentOverlapRejectsRepeatingRows(t *testing.T) {
	s := testDocument(15)
	raw, _ := s.Screenshot(t.Context())
	view, _ := s.DocumentViewport(t.Context(), "", "")
	a, _ := readDocumentFrame(raw, view)
	b, _ := readDocumentFrame(raw, view)
	// Make both frames cycle through the same six distinct rows at different offsets.
	for _, part := range []struct {
		frame *documentFrame
		shift int
	}{{a, 0}, {b, 3}} {
		for y := range part.frame.rows {
			row := byte((y + part.shift) % 6)
			part.frame.rows[y] = uint32(row)
			pixels := part.frame.body.Pix[y*part.frame.body.Stride : (y+1)*part.frame.body.Stride]
			for x := range pixels {
				pixels[x] = row
			}
		}
	}
	if shift := documentShift(a, b); shift != 0 {
		t.Fatalf("unproven overlap accepted: %d", shift)
	}
}

func TestOversizedDocumentPNGReturnsTheOriginalAfterRestoring(t *testing.T) {
	s := testDocument(300)
	s.stride, s.noisy = 300, true
	s.area, s.displaySize = image.Rect(5, 6, 995, 566), image.Pt(1000, 572)
	original, _ := s.Screenshot(t.Context())
	if len(original) >= evidenceBytes {
		t.Fatal("the original viewport must fit the evidence budget")
	}
	got, ok := captureDocument(t.Context(), s, fixtureApp, "首", "尾", original)
	if ok || s.pos != 0 || !bytes.Equal(got, original) || !slices.Equal(s.scrolls, []bool{true, false}) {
		t.Fatalf("complete=%v pos=%d identical=%v scrolls=%v", ok, s.pos, bytes.Equal(got, original), s.scrolls)
	}
}
