package ios

import (
	"context"
	"crypto/sha256"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
)

var errDocument = errors.New("WDA could not verify a public scrolling document")

type DocumentFrame struct {
	Area           image.Rectangle
	ScreenSize     image.Point
	AtStart, AtEnd bool
	Identity       string
	start, end     string
	scale          int
	tree           [32]byte
}

// This state belongs to the bound WDA session and is consumed by one gesture.
type DocumentScroller struct {
	Session *Session
	last    atomic.Pointer[DocumentFrame]
}

type docElement struct {
	XMLName     xml.Name
	Type        string       `xml:"type,attr"`
	Visible     string       `xml:"visible,attr"`
	Enabled     string       `xml:"enabled,attr"`
	Selected    string       `xml:"selected,attr"`
	Accessible  string       `xml:"accessible,attr"`
	Bundle      string       `xml:"bundleId,attr"`
	PID         int          `xml:"processId,attr"`
	Name        string       `xml:"name,attr"`
	Label       string       `xml:"label,attr"`
	Value       string       `xml:"value,attr"`
	Placeholder string       `xml:"placeholderValue,attr"`
	Focused     string       `xml:"focused,attr"`
	X           string       `xml:"x,attr"`
	Y           string       `xml:"y,attr"`
	W           string       `xml:"width,attr"`
	H           string       `xml:"height,attr"`
	Children    []docElement `xml:",any"`
}

func (e *docElement) bounds() (image.Rectangle, bool) {
	var n [4]int
	for i, s := range []string{e.X, e.Y, e.W, e.H} {
		v, err := strconv.Atoi(s)
		if err != nil || v < 0 || v > 8192 {
			return image.Rectangle{}, false
		}
		n[i] = v
	}
	return image.Rect(n[0], n[1], n[0]+n[2], n[1]+n[3]), n[2] > 0 && n[3] > 0
}

func readDocumentTree(raw, app, start, end string, screen image.Point) (DocumentFrame, error) {
	if len(raw) == 0 || len(raw) > 1024*1024 {
		return DocumentFrame{}, errDocument
	}
	var root docElement
	if xml.Unmarshal([]byte(raw), &root) != nil {
		return DocumentFrame{}, errDocument
	}
	if root.XMLName.Local == "AppiumAUT" && len(root.Children) == 1 {
		root = root.Children[0]
	}
	if root.Type != "XCUIElementTypeApplication" || root.Bundle != app || root.PID <= 0 {
		return DocumentFrame{}, errDocument
	}
	var frame DocumentFrame
	application, windows, scrolls, starts, ends, nodes := 0, 0, 0, 0, 0, 0
	header := ""
	var surrounding []image.Rectangle
	full := image.Rectangle{Max: screen}
	var visit func(*docElement, bool, bool, int) bool
	visit = func(n *docElement, doc, nav bool, depth int) bool {
		nodes++
		if nodes > 12000 || depth > 64 || n.XMLName.Local != n.Type || n.XMLName.Space != "" {
			return false
		}
		if n.Visible == "false" {
			return true
		}
		area, ok := n.bounds()
		if n.Visible != "true" || !ok {
			return false
		}
		switch n.Type {
		case "XCUIElementTypeApplication":
			application++
			if depth != 0 || area != full {
				return false
			}
		case "XCUIElementTypeWindow":
			windows++
			if depth != 1 || area != full {
				return false
			}
		case "XCUIElementTypeNavigationBar":
			if doc || header != "" || strings.TrimSpace(n.Name) == "" {
				return false
			}
			nav = true
			surrounding = append(surrounding, area)
			header = n.Name
		case "XCUIElementTypeScrollView":
			scrolls++
			if nav || doc || !area.In(full) || area.Dx() < 60 || area.Dy() < 100 {
				return false
			}
			frame.Area = area
			doc = true
		case "XCUIElementTypeStaticText":
			if !doc {
				surrounding = append(surrounding, area)
			}
			if doc && area.In(frame.Area) {
				if n.Label == start {
					starts++
				}
				if n.Label == end {
					ends++
				}
			}
		case "XCUIElementTypeButton":
			if !nav {
				return false
			}
		case "XCUIElementTypeOther":
			if len(n.Children) == 0 {
				return false
			}
		default:
			return false
		}
		for i := range n.Children {
			if !visit(&n.Children[i], doc, nav, depth+1) {
				return false
			}
		}
		return true
	}
	if !visit(&root, false, false, 0) || application != 1 || windows != 1 || scrolls != 1 || header == "" || starts > 1 || ends > 1 {
		return DocumentFrame{}, errDocument
	}
	for _, r := range surrounding {
		if r.Overlaps(frame.Area) {
			return DocumentFrame{}, errDocument
		}
	}
	frame.AtStart, frame.AtEnd = starts == 1, ends == 1
	frame.Identity = fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s/%d/%s", app, root.PID, header))))
	frame.tree = sha256.Sum256([]byte(raw))
	return frame, nil
}

func documentGet[T any](ctx context.Context, s *Session, path string) (T, error) {
	response, err := s.command(ctx, http.MethodGet, path, nil)
	if err != nil {
		var zero T
		return zero, err
	}
	return decodeValue[T](response)
}

type docGeometry struct {
	X, Y          *int
	Width, Height int
}

func (g docGeometry) rect() image.Rectangle {
	if g.X == nil || g.Y == nil || *g.X < 0 || *g.Y < 0 || *g.X > 8192 || *g.Y > 8192 || g.Width <= 0 || g.Height <= 0 || g.Width > 8192 || g.Height > 8192 {
		return image.Rectangle{}
	}
	return image.Rect(*g.X, *g.Y, *g.X+g.Width, *g.Y+g.Height)
}

func (d *DocumentScroller) inspect(ctx context.Context, start, end string) (DocumentFrame, error) {
	s := d.Session
	if start == "" || end == "" || start == end || s == nil {
		return DocumentFrame{}, errDocument
	}
	rotation, err := documentGet[map[string]int](ctx, s, "/rotation")
	if err != nil {
		return DocumentFrame{}, err
	}
	if len(rotation) != 3 {
		return DocumentFrame{}, errDocument
	}
	for _, axis := range []string{"x", "y", "z"} {
		if v, ok := rotation[axis]; !ok || v != 0 {
			return DocumentFrame{}, errDocument
		}
	}
	screen, err := documentGet[struct {
		ScreenSize docGeometry
		Scale      int
		DisplayID  *int
	}](ctx, s, "/wda/screen")
	if err != nil {
		return DocumentFrame{}, err
	}
	points := image.Pt(screen.ScreenSize.Width, screen.ScreenSize.Height)
	if screen.DisplayID == nil || screen.Scale < 1 || screen.Scale > 3 || points.X <= 0 || points.Y <= points.X || points.Y > 4096 {
		return DocumentFrame{}, errDocument
	}
	displays, err := documentGet[[]struct {
		DisplayID *int
		IsMain    bool
	}](ctx, s, "/wda/screens")
	if err != nil || len(displays) != 1 || !displays[0].IsMain || displays[0].DisplayID == nil || *displays[0].DisplayID != *screen.DisplayID {
		return DocumentFrame{}, errDocument
	}
	window, err := documentGet[docGeometry](ctx, s, "/window/rect")
	if err != nil || window.rect() != (image.Rectangle{Max: points}) {
		return DocumentFrame{}, errDocument
	}
	tree, err := s.HandoffSource(ctx)
	if err != nil {
		return DocumentFrame{}, err
	}
	f, err := readDocumentTree(tree, s.appID, start, end, points)
	if err != nil {
		return DocumentFrame{}, err
	}
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return DocumentFrame{}, ErrAppNotForeground
	}
	f.start, f.end, f.scale = start, end, screen.Scale
	f.Identity += fmt.Sprintf("/%d", *screen.DisplayID)
	f.ScreenSize = points.Mul(screen.Scale)
	f.Area = image.Rectangle{Min: f.Area.Min.Mul(screen.Scale), Max: f.Area.Max.Mul(screen.Scale)}
	return f, nil
}

func (d *DocumentScroller) Viewport(ctx context.Context, start, end string) (DocumentFrame, error) {
	frame, err := d.inspect(ctx, start, end)
	if err != nil {
		d.last.Store(nil)
		return DocumentFrame{}, err
	}
	d.last.Store(&frame)
	return frame, nil
}

func (d *DocumentScroller) Scroll(ctx context.Context, area image.Rectangle, forward bool) error {
	expected := d.last.Swap(nil)
	if expected == nil || area.Empty() || expected.Area != area {
		return errDocument
	}
	live, err := d.inspect(ctx, expected.start, expected.end)
	if err != nil {
		return err
	}
	if live != *expected {
		return errDocument
	}
	element, err := d.Session.FindUnique(ctx, "-ios predicate string", `type == "XCUIElementTypeScrollView" AND visible == 1`)
	if err != nil || element == "" {
		return errDocument
	}
	rect, err := documentGet[docGeometry](ctx, d.Session, "/element/"+element+"/rect")
	box := rect.rect()
	if err != nil || box.Empty() || (image.Rectangle{Min: box.Min.Mul(live.scale), Max: box.Max.Mul(live.scale)}) != area {
		return errDocument
	}
	if locked, err := d.Session.IsLocked(ctx); err != nil || locked {
		return errDocument
	}
	if popup, err := d.Session.Alert(ctx); err != nil || popup != nil {
		return errDocument
	}
	if app, err := d.Session.Foreground(ctx); err != nil || app != d.Session.appID {
		return ErrAppNotForeground
	}
	// Use the inspected element's local point coordinates. Binding the request to
	// its WDA element id prevents substituting a foreground app at execution.
	width, height := float64(area.Dx())/float64(live.scale), float64(area.Dy())/float64(live.scale)
	from, to := height*0.75, height*0.25
	if !forward {
		from, to = to, from
	}
	_, err = d.Session.command(ctx, http.MethodPost, "/wda/element/"+element+"/dragfromtoforduration", map[string]float64{
		"fromX": width / 2, "toX": width / 2, "fromY": from, "toY": to, "duration": 0,
	})
	return err
}
