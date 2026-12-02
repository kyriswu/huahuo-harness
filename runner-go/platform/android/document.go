package android

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"regexp"
	"strconv"
	"strings"
)

var documentDisplay = regexp.MustCompile(`(?m)^[ \t]*Display: mDisplayId=([0-9]+)\b`)
var documentDimensions = regexp.MustCompile(`\bcur=([0-9]{1,5})x([0-9]{1,5})\b`)

type DocumentFrame struct {
	ScreenSize     image.Point
	Area           image.Rectangle
	Identity       string
	AtStart, AtEnd bool
	start, end     string
	visible        [32]byte
}

// Keep the report scope to one app-owned, scrollable document. The device tree
// and input coordinates use physical display pixels. An unrecognized surface
// remains eligible for the normal viewport screenshot only.
func (s *Session) DocumentViewport(ctx context.Context, app, start, end string) (DocumentFrame, error) {
	frame, err := s.inspectDocument(ctx, app, start, end)
	if err != nil {
		s.documentFrame.Store(nil)
		return DocumentFrame{}, err
	}
	s.documentFrame.Store(&frame)
	return frame, nil
}

func (s *Session) inspectDocument(ctx context.Context, app, start, end string) (DocumentFrame, error) {
	if !validApp(app) || start == "" || end == "" || start == end {
		return DocumentFrame{}, ErrUI
	}
	nodes, err := s.Hierarchy(ctx, app)
	if err != nil {
		return DocumentFrame{}, err
	}
	window, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "window", "displays")
	if err != nil {
		return DocumentFrame{}, err
	}
	focus := focusedWindow.FindAllSubmatch(window, -1)
	if len(focus) != 1 || !component.Match(focus[0][1]) || !strings.HasPrefix(string(focus[0][1]), app+"/") {
		return DocumentFrame{}, ErrForeground
	}
	display := documentDisplay.FindAllSubmatch(window, -1)
	dimensions := documentDimensions.FindAllSubmatch(window, -1)
	if len(display) != 1 || string(display[0][1]) != "0" || len(dimensions) != 1 {
		return DocumentFrame{}, ErrUI
	}
	width, _ := strconv.Atoi(string(dimensions[0][1]))
	height, _ := strconv.Atoi(string(dimensions[0][2]))
	frame, err := documentFrame(nodes, app, strings.TrimSpace(string(focus[0][0])), start, end)
	if err != nil {
		return DocumentFrame{}, err
	}
	if width <= 0 || height <= 0 || width > 16384 || height > 16384 || !frame.Area.In(image.Rect(0, 0, width, height)) {
		return DocumentFrame{}, ErrUI
	}
	frame.ScreenSize = image.Pt(width, height)
	return frame, nil
}

func documentFrame(nodes []Node, app, window, start, end string) (DocumentFrame, error) {
	var frame DocumentFrame
	root, scroll := -1, -1
	for i, n := range nodes {
		if !n.Visible {
			continue
		}
		class := strings.ToLower(n.ClassName)
		if n.PackageName != app || n.Password || n.Editable || class == "" || strings.Contains(class, "edittext") ||
			strings.Contains(class, "autocomplete") || strings.Contains(class, "dialog") || n.ResourceID == "android:id/parentPanel" {
			return DocumentFrame{}, ErrUI
		}
		if n.Parent < 0 {
			if root >= 0 {
				return DocumentFrame{}, ErrUI
			}
			root = i
		}
		if n.Scrollable {
			switch n.ClassName {
			case "android.widget.ScrollView", "android.widget.ListView", "androidx.core.widget.NestedScrollView",
				"androidx.recyclerview.widget.RecyclerView", "android.view.View", "android.view.ViewGroup":
			default:
				return DocumentFrame{}, ErrUI
			}
			if scroll >= 0 || !n.Enabled {
				return DocumentFrame{}, ErrUI
			}
			scroll = i
		}
	}
	if scroll < 0 || root < 0 {
		return DocumentFrame{}, ErrUI
	}
	b := nodes[scroll].Bounds
	area := image.Rect(b.Left, b.Top, b.Right, b.Bottom)
	rb := nodes[root].Bounds
	if b.Left < 0 || b.Top < 0 || b.Right > 16384 || b.Bottom > 16384 || area.Dx() < 80 || area.Dy() < 120 ||
		!area.In(image.Rect(rb.Left, rb.Top, rb.Right, rb.Bottom)) {
		return DocumentFrame{}, ErrUI
	}
	lineage := make([]bool, len(nodes))
	for i := scroll; i >= 0; i = nodes[i].Parent {
		lineage[i] = true
	}
	inside := make([]bool, len(nodes))
	actionable := make([]bool, len(nodes))
	surface := sha256.New()
	fmt.Fprintf(surface, "%s\x00%s\x00%s\x00", app, window, area)
	header := false
	content := sha256.New()
	starts, ends := 0, 0
	for i, n := range nodes {
		inside[i] = i == scroll || (n.Parent >= 0 && inside[n.Parent])
		actionable[i] = n.Clickable || (n.Parent >= 0 && actionable[n.Parent])
		if !n.Visible {
			continue
		}
		rect := image.Rect(n.Bounds.Left, n.Bounds.Top, n.Bounds.Right, n.Bounds.Bottom)
		if lineage[i] {
			fmt.Fprintf(surface, "%s\x00%s\x00", n.ClassName, n.ResourceID)
		}
		if inside[i] {
			fmt.Fprintf(content, "%s\x00%s\x00%s\x00%s\x00%s\n", n.ClassName, n.ResourceID, n.Text, n.Description, rect)
			if i != scroll && rect.In(area) {
				if n.Text == start || n.Description == start {
					starts++
				}
				if n.Text == end || n.Description == end {
					ends++
				}
			}
			continue
		}
		if lineage[i] {
			continue
		}
		if rect.Overlaps(area) {
			return DocumentFrame{}, ErrUI
		}
		// A fixed title distinguishes two documents in the same activity
		// that share the same scroll widget. Generic back buttons do not.
		// Flutter and Compose may expose a static title through content-desc on a View.
		if rect.Max.Y <= area.Min.Y && !actionable[i] && (n.ClassName == "android.widget.TextView" || n.ClassName == "android.view.View") {
			label := strings.TrimSpace(n.Text)
			if label == "" {
				label = strings.TrimSpace(n.Description)
			}
			if label != "" && label != "返回" && !strings.EqualFold(label, "back") {
				header = true
				fmt.Fprintf(surface, "%s\x00%s\x00%s\x00", n.ResourceID, label, rect)
			}
		}
	}
	if !header || starts > 1 || ends > 1 {
		return DocumentFrame{}, ErrUI
	}
	frame.Area, frame.Identity = area, hex.EncodeToString(surface.Sum(nil))
	frame.start, frame.end, frame.AtStart, frame.AtEnd = start, end, starts == 1, ends == 1
	copy(frame.visible[:], content.Sum(nil))
	return frame, nil
}

func (s *Session) ScrollDocument(ctx context.Context, app string, area image.Rectangle, forward bool) error {
	expected := s.documentFrame.Swap(nil)
	if expected == nil || expected.Area != area || area.Empty() {
		return ErrUI
	}
	current, err := s.inspectDocument(ctx, app, expected.start, expected.end)
	if err != nil {
		return err
	}
	if current != *expected {
		return ErrUI
	}
	if err = s.Verify(ctx); err != nil {
		return err
	}
	x := strconv.Itoa(area.Min.X + area.Dx()/2)
	from, to := area.Min.Y+area.Dy()*3/4, area.Min.Y+area.Dy()/4
	if !forward {
		from, to = to, from
	}
	_, err = s.command(ctx, smallLimit, commandTimeout, "shell", "input", "swipe", x, strconv.Itoa(from), x, strconv.Itoa(to), "650")
	return err
}
