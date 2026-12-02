package runner

import (
	"bytes"
	"context"
	"hash/crc32"
	"image"
	"image/draw"
	"image/png"
	"io"
	"slices"
	"strings"
	"time"
)

// Area is the visible document body in screenshot pixels. Identity identifies
// the same document and container across scrolls, even with neither anchor visible.
type DocumentViewport struct {
	Area           image.Rectangle
	ScreenSize     image.Point // Raw display pixels, when reported by the driver.
	AtStart, AtEnd bool
	Identity       string
}

type documentScroller interface {
	DocumentViewport(context.Context, string, string) (DocumentViewport, error)
	// Immediately before sending a gesture, both drivers check the live app,
	// window, container and content against their last DocumentViewport observation.
	ScrollDocument(context.Context, image.Rectangle, bool) error
}

const (
	documentFrameLimit = 8
	documentPixels     = 8 << 20
)

type documentFrame struct {
	body   *image.NRGBA
	screen image.Point
	rows   []uint32
	view   DocumentViewport
}

func readDocumentFrame(raw []byte, view DocumentViewport) (*documentFrame, bool) {
	if len(raw) == 0 || len(raw) > 6<<20 {
		return nil, false
	}
	size, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || size.Width > 4096 || size.Height > 4096 || int64(size.Width)*int64(size.Height) > 5<<20 {
		return nil, false
	}
	area := view.Area
	screen := image.Pt(size.Width, size.Height)
	if area.Empty() || !area.In(image.Rect(0, 0, size.Width, size.Height)) || (view.ScreenSize != (image.Point{}) && view.ScreenSize != screen) {
		return nil, false
	}
	src, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, false
	}
	body := image.NewNRGBA(image.Rect(0, 0, area.Dx(), area.Dy()))
	draw.Draw(body, body.Bounds(), src, area.Min, draw.Src)
	rows := make([]uint32, area.Dy())
	for i := range rows {
		rows[i] = crc32.ChecksumIEEE(body.Pix[i*body.Stride : (i+1)*body.Stride])
	}
	return &documentFrame{body: body, screen: screen, rows: rows, view: view}, true
}

func (a *documentFrame) same(b *documentFrame) bool {
	return a.view == b.view && a.screen == b.screen && bytes.Equal(a.body.Pix, b.body.Pix)
}

// A blank margin or repeating list cannot establish the scroll offset. Require
// one unique, textured overlap and confirm its actual pixels before stitching.
func documentShift(a, b *documentFrame) int {
	if a.screen != b.screen || a.view.Area != b.view.Area || a.view.Identity != b.view.Identity || slices.Equal(a.rows, b.rows) {
		return 0
	}
	h := len(a.rows)
	match := 0
	for offset := 1; offset <= h-max(12, h/5); offset++ {
		rows := a.rows[offset:]
		if !slices.Equal(rows, b.rows[:len(rows)]) {
			continue
		}
		changes := 0
		for y := 1; y < len(rows) && changes < 3; y++ {
			if rows[y] != rows[y-1] {
				changes++
			}
		}
		if changes < 3 || !bytes.Equal(a.body.Pix[offset*a.body.Stride:], b.body.Pix[:len(rows)*b.body.Stride]) {
			continue
		}
		if match != 0 {
			return 0
		}
		match = offset
	}
	return match
}

type documentPNG struct {
	data bytes.Buffer
	ctx  context.Context
}

func (p *documentPNG) Write(b []byte) (int, error) {
	if err := p.ctx.Err(); err != nil {
		return 0, err
	}
	if len(b) > evidenceBytes-p.data.Len() {
		return 0, io.ErrShortWrite
	}
	return p.data.Write(b)
}

// The caller opts in only for a public, read-only document. Failure always
// preserves the original evidence, including when the first view cannot be restored.
func captureDocument(ctx context.Context, session Session, appID, startText, endText string, original []byte) (out []byte, complete bool) {
	driver, ok := session.(documentScroller)
	if !ok || appID == "" || strings.TrimSpace(startText) == "" || strings.TrimSpace(endText) == "" ||
		strings.TrimSpace(startText) == strings.TrimSpace(endText) || len(original) == 0 || len(original) > evidenceBytes {
		return original, false
	}
	ctx, stop := context.WithTimeout(ctx, 40*time.Second)
	defer stop()
	deadline, _ := ctx.Deadline()
	work, stopWork := context.WithDeadline(ctx, deadline.Add(-time.Until(deadline)/3))
	defer stopWork()

	var initial DocumentViewport
	lost := false
	viewport := func(c context.Context) (DocumentViewport, bool) {
		if lost || c.Err() != nil {
			return DocumentViewport{}, false
		}
		if err := verifyForeground(c, session, appID); err != nil {
			lost = err == ErrAppNotForeground || c.Err() == nil
			return DocumentViewport{}, false
		}
		v, err := driver.DocumentViewport(c, startText, endText)
		if err != nil {
			lost = c.Err() == nil
			return DocumentViewport{}, false
		}
		if v.Identity == "" || v.Area.Empty() || (initial.Identity != "" && (v.Identity != initial.Identity || v.Area != initial.Area || v.ScreenSize != initial.ScreenSize)) {
			lost = true
			return DocumentViewport{}, false
		}
		return v, true
	}
	initial, ok = viewport(work)
	if !ok || !initial.AtStart {
		return original, false
	}
	readAfter := func(c context.Context, before DocumentViewport) (*documentFrame, bool) {
		raw, err := session.Screenshot(c)
		after, ok := viewport(c)
		if err != nil || !ok || before != after {
			return nil, false
		}
		return readDocumentFrame(raw, after)
	}
	read := func(c context.Context) (*documentFrame, bool) {
		before, ok := viewport(c)
		if !ok {
			return nil, false
		}
		return readAfter(c, before)
	}
	first, ok := readDocumentFrame(original, initial)
	if !ok {
		return original, false
	}
	current, ok := readAfter(work, initial)
	if !ok || !first.same(current) {
		return original, false
	}
	forwardMoves := 0
	unobservedMove := false
	move := func(c context.Context, from *documentFrame, forward bool) (*documentFrame, bool) {
		if lost || c.Err() != nil {
			return nil, false
		}
		if err := verifyForeground(c, session, appID); err != nil {
			lost = err == ErrAppNotForeground || c.Err() == nil
			return nil, false
		}
		if forward {
			forwardMoves++
			unobservedMove = true
		}
		if err := driver.ScrollDocument(c, from.view.Area, forward); err != nil {
			lost = c.Err() == nil
			return nil, false
		}
		return read(c)
	}
	defer func() {
		if forwardMoves == 0 {
			return
		}
		back, ok := current, !lost
		// A timed-out gesture can land. Only reverse it if a fresh frame still
		// proves the original location or the adjacent portion of this document.
		if unobservedMove && ok {
			back, ok = read(ctx)
			if ok {
				ok = back.same(current) || documentShift(current, back) != 0
			}
		}
		for i := 0; ok && !first.same(back) && i <= forwardMoves; i++ {
			next, moved := move(ctx, back, false)
			ok = moved && documentShift(next, back) != 0
			back = next
		}
		if !ok || !first.same(back) {
			out, complete = original, false
		}
	}()

	width := initial.Area.Dx()
	pixels := first.body.Pix
	for !current.view.AtEnd {
		if forwardMoves >= documentFrameLimit-1 {
			return original, false
		}
		next, ok := move(work, current, true)
		if !ok {
			return original, false
		}
		shift := documentShift(current, next)
		if shift == 0 {
			return original, false
		}
		current, unobservedMove = next, false
		tail := next.body.Pix[(len(next.rows)-shift)*next.body.Stride:]
		if len(pixels)+len(tail) > documentPixels*4 || (len(pixels)+len(tail))/(4*width) > 12288 {
			return original, false
		}
		pixels = append(pixels, tail...)
	}
	img := &image.NRGBA{Pix: pixels, Stride: width * 4, Rect: image.Rect(0, 0, width, len(pixels)/(width*4))}
	encoded := documentPNG{ctx: work}
	if err := png.Encode(&encoded, img); err != nil || work.Err() != nil {
		return original, false
	}
	return encoded.data.Bytes(), true
}
