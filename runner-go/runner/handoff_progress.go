package runner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"

	"huahuo.dev/harness/runner/protocol"
)

// Only salted marks are checkpointed. Native adapters return reportable labels
// separately so private text cannot be printed or used as a completion receipt.
type HandoffLayout struct {
	Marks      []string
	InProgress bool
	Loading    bool
	Labels     []string
}

func (p *HandoffLayout) Mark(salt, class, label string) {
	if label == "" || len(label) > 256 || len(p.Marks) >= 96 || strings.IndexFunc(label, unicode.IsDigit) >= 0 {
		return
	}
	h := sha256.Sum256([]byte(salt + "\x00" + class + "\x00" + label))
	id := hex.EncodeToString(h[:8])
	if !slices.Contains(p.Marks, id) {
		p.Marks = append(p.Marks, id)
	}
}

type layoutReader interface {
	HandoffLayout(context.Context, []string, string) (*HandoffLayout, error)
}

func readHandoffLayout(ctx context.Context, s Session, j *Journal) *HandoffLayout {
	reader, ok := s.(layoutReader)
	if !ok {
		return nil
	}
	job := j.Assignment.Job
	lock, ok := s.(interface {
		IsLocked(context.Context) (bool, error)
	})
	if !ok {
		return nil
	}
	inApp := func() bool {
		locked, err := lock.IsLocked(ctx)
		return err == nil && !locked && verifyForeground(ctx, s, job.AppID) == nil
	}
	if !inApp() {
		return nil
	}
	layout, err := reader.HandoffLayout(ctx, job.Recovery.NavigationLabels, job.RunID)
	if err != nil || layout == nil || !inApp() {
		return nil
	}
	return normalizeHandoffLayout(layout)
}

func normalizeHandoffLayout(layout *HandoffLayout) *HandoffLayout {
	if layout == nil || len(layout.Marks) < 2 && !layout.Loading {
		return nil
	}
	slices.Sort(layout.Marks)
	return layout
}
func differentHandoffLayout(a, b []string) bool {
	if len(a) < 2 || len(b) < 2 {
		return false
	}
	same := 0
	for _, key := range a {
		if slices.Contains(b, key) {
			same++
		}
	}
	return 2*same < len(a) && 2*same < len(b)
}

const (
	handoffChanged    = "Runner 正在核验当前页面是否达到本步目标。"
	handoffRechecking = "仍未看到本步完成标志，Runner 正在再次核验。"
	handoffInput      = "已进入另一页面，页面上仍有输入控件。请查看当前步骤还需要完成什么。"
	handoffOriginal   = "已回到人工操作开始时的页面。"
)

type handoffMismatch struct {
	message string
	image   []byte
}

func (m *handoffMismatch) Error() string { return m.message }

type handoffProgress struct {
	next, first   time.Time
	count         int
	requested     bool
	previousImage []byte
	documentID    string
	scrolls       int
	hint          string
}

// A changed screen is a cue to inspect, never evidence that an action passed.
func (p *handoffProgress) update(now time.Time, layout *HandoffLayout, origin []string) (hint string, finish bool) {
	if layout == nil {
		return "", false
	}
	previous := p.hint
	changed := differentHandoffLayout(origin, layout.Marks) || layout.Loading && len(origin) >= 2 && !slices.Equal(origin, layout.Marks)
	if (!p.requested && !changed) || layout.InProgress {
		p.first = time.Time{}
		p.count = 0
		p.previousImage = nil
		p.requested = false
		switch {
		case changed:
			p.hint = handoffInput
		case previous != "":
			p.hint = handoffOriginal
		}
	} else {
		if p.count == 0 {
			p.first = now
		}
		p.count++
		p.hint = handoffChanged
		if now.Sub(p.first) >= 20*time.Second {
			p.hint = handoffRechecking
		}
		finish = p.count >= 3 && now.Sub(p.first) >= 45*time.Second
	}
	if previous != p.hint {
		hint = p.hint
	}
	return
}

// A document gesture requires the two anchors the author approved. The native
// driver revalidates the scroll surface immediately before dispatch.
func (p *handoffProgress) scrollDocument(ctx context.Context, s Session, j *Journal, step protocol.Step, stillOpen func() bool) bool {
	doc := j.Assignment.Job.PublicDocumentScreenshot
	scroller, ok := s.(documentScroller)
	if !ok || doc == nil || p.scrolls >= 2 || step.VerifyAction || sensitiveHandoffStep(step) || doc.StartText == "" || doc.EndText == "" || doc.StartText == doc.EndText {
		return false
	}
	if (step.Target.Using != "accessibility id" || step.Target.Value != doc.EndText) && (step.ExpectedText == nil || *step.ExpectedText != doc.EndText) {
		return false
	}
	probe, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	view, err := scroller.DocumentViewport(probe, doc.StartText, doc.EndText)
	if err != nil || view.Identity == "" || view.Area.Empty() || view.AtEnd || p.scrolls == 0 && !view.AtStart || p.scrolls > 0 && p.documentID != view.Identity {
		return false
	}
	if !stillOpen() {
		return false
	}
	if done, err := (Executor{}).explicitHandoffObserved(probe, s, j, step, nil); done || err != nil || probe.Err() != nil {
		return false
	}
	p.scrolls++
	p.documentID = view.Identity
	return scroller.ScrollDocument(probe, view.Area, true) == nil
}

// Later read-only conditions may be recorded as observations on the original
// step. Never advance its checkpoint, submit data, or claim those steps ran.
func (e Executor) reviewFollowingAssertions(ctx context.Context, s Session, j *Journal) error {
	probe, stop := context.WithTimeout(ctx, 12*time.Second)
	defer stop()
	current := j.Assignment.Job.Steps[j.Checkpoint]
	for _, next := range j.Assignment.Job.Steps[j.Checkpoint+1:] {
		if next.Action != "assertText" && next.Action != "assertVisible" && next.Action != "wait" {
			return e.append(j, "recovery", current.ID, "前一步结果尚未核实，后续操作「"+next.ID+"」保留未执行。", false)
		}
		if probe.Err() != nil {
			break
		}
		frame, err := markerFrame(probe, s, j, []protocol.Locator{next.Target}, next.ExpectedText)
		if err != nil || len(frame) != 1 {
			continue
		}
		found, err := matchingElement(frame[0], next.ExpectedText, true)
		if err != nil || found == nil || found.Ref == "" {
			continue
		}
		if err = e.append(j, "recovery", current.ID, "已在当前页面单独读到后续检查「"+next.ID+"」要求的结果。", false); err != nil {
			return err
		}
	}
	return nil
}

func (p *handoffProgress) check(ctx context.Context, e Executor, s Session, j *Journal, step protocol.Step, layout *HandoffLayout, now time.Time, recheck bool, mark func(bool, time.Time) error, stillOpen func() bool) error {
	if recheck {
		p.requested = true
	}
	if _, ok := s.(layoutReader); !ok || !recheck && now.Before(p.next) {
		return nil
	}
	p.next = now.Add(5 * time.Second)
	deadline, cancel := context.WithDeadline(ctx, time.UnixMilli(j.HandoffUntil))
	defer cancel()
	read := func() *HandoffLayout {
		probe, stop := context.WithTimeout(deadline, 16*time.Second)
		defer stop()
		return readHandoffLayout(probe, s, j)
	}
	if layout == nil {
		layout = read()
	}
	if len(j.HandoffOrigin) == 0 && layout != nil && len(layout.Marks) >= 2 && !p.requested {
		j.HandoffOrigin = layout.Marks
		return e.append(j, "recovery", step.ID, "已读取人工操作开始时的页面，等待本步完成标志。", false)
	}
	hint, end := p.update(now, layout, j.HandoffOrigin)
	if layout == nil {
		return nil
	}
	if end && j.HandoffViewRevision > 0 {
		// An operator's recheck can arrive before the action is complete.
		// Keep observing the same step until there is proof or its deadline.
		*p = handoffProgress{
			next:       time.UnixMilli(j.HandoffUntil),
			documentID: p.documentID,
			scrolls:    p.scrolls,
		}
		if err := mark(false, now); err != nil {
			return err
		}
		return e.append(j, "recovery", step.ID, "还没看到完成标志，继续等待。", false)
	}
	verifying := !p.first.IsZero()
	if err := mark(verifying, now); err != nil {
		return err
	}
	if verifying && p.count >= 2 && !end && p.scrollDocument(ctx, s, j, step, stillOpen) {
		return e.append(j, "recovery", step.ID, "已在用例指定的只读文档内向下查找，继续核对原完成条件。", false)
	}
	if hint == "" && !end {
		message := "本次查看仍未读到完成标志，继续等待人工操作。"
		if verifying {
			message = "已再次读取当前页面，继续核对本步完成标志。"
		}
		return e.append(j, "recovery", step.ID, message+layout.caption(), false)
	}
	if hint != "" {
		if verifying {
			hint += layout.caption()
		}
		if err := e.append(j, "recovery", step.ID, hint, false); err != nil {
			return err
		}
	}
	var after *HandoffLayout
	var img []byte
	if verifying && e.Screenshots {
		capture, stop := context.WithTimeout(deadline, 5*time.Second)
		raw, err := scopedScreenshot(capture, s, j.Assignment.Job.AppID)
		stop()
		if err == nil {
			after = read()
			if after != nil && !after.InProgress && !differentHandoffLayout(layout.Marks, after.Marks) {
				img = raw
			}
		}
	}
	if len(img) > 0 {
		if len(p.previousImage) > 0 && hint != "" {
			message := "两次截图中的页面画面一致。"
			if !sameRecoveryView(p.previousImage, img) {
				message = "再次截图时，页面画面已有变化。"
			}
			if err := e.append(j, "recovery", step.ID, message, false); err != nil {
				return err
			}
		}
		p.previousImage = img
	}
	if !end {
		return nil
	}
	// A late frame or pending operator action wins over the timeout.
	if after == nil {
		after = read()
	}
	if after == nil || after.InProgress || !p.requested && !after.Loading && !differentHandoffLayout(j.HandoffOrigin, after.Marks) {
		return nil
	}
	probe, stop := context.WithTimeout(deadline, 16*time.Second)
	defer stop()
	done, err := (Executor{}).explicitHandoffObserved(probe, s, j, step, nil)
	if done || err != nil && !interruptedPageRead(err) || deadline.Err() != nil || time.Now().UnixMilli() >= j.HandoffUntil {
		return nil
	}
	if err != nil || probe.Err() != nil {
		// A transient target lookup cannot extend machine verification into a
		// new human wait. Reconfirm the scoped page before reporting uncertainty.
		current := read()
		if current == nil || current.InProgress || !p.requested && !current.Loading && !differentHandoffLayout(j.HandoffOrigin, current.Marks) {
			return nil
		}
		if differentHandoffLayout(after.Marks, current.Marks) {
			img = nil
		}
		after = current
	}
	actual := "已读取目标应用当前页面" + after.caption()
	expected := step.CompletionDescription
	if expected == "" {
		expected = "用例指定的完成标志"
	}
	if !stillOpen() {
		return nil
	}
	message := fmt.Sprintf("%s。%d 次读取中仍未核实%s。", strings.TrimSuffix(actual, "。"), p.count, shortText(expected, 120))
	if len(img) == 0 {
		if e.Screenshots {
			message += " 本次未取得目标应用的截图。"
		} else {
			message += " 此 Runner 未开启报告截图。"
		}
	}
	return &handoffMismatch{message, img}
}

func (layout *HandoffLayout) caption() string {
	if layout.Loading {
		return " 当前页面显示加载中。"
	}
	var labels []string
	for _, label := range layout.Labels {
		if len(labels) < 3 && !slices.Contains(labels, label) {
			labels = append(labels, label)
		}
	}
	if len(labels) == 0 {
		return ""
	}
	return " 当前可见「" + strings.Join(labels, "」「") + "」。"
}
