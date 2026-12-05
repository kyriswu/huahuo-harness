package runner

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

var errExternalEvidence = errors.New("无法确认这个结果是在本次人工等待后产生，或无法确定能否安全点按。请核对当前步骤，Runner 已暂停。")
var stateMarkerID = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.-]{0,127}$`)

// No app text or sampled values are kept. Absence is valid only for this signed
// sequence, case execution and physical device.
type externalBaseline struct {
	RunID    string   `json:"runId"`
	Hardware string   `json:"hardware"`
	WaitStep string   `json:"waitStep"`
	Missing  []string `json:"missing,omitempty"`
}

func markerID(job protocol.Job, l protocol.Locator) string {
	if l.Using != "id" {
		return ""
	}
	id := l.Value
	if job.Platform == protocol.Android {
		id = strings.TrimPrefix(id, job.AppID+":id/")
	}
	if !stateMarkerID.MatchString(id) {
		return ""
	}
	return id
}

// Derive the sealed block from the signed steps every time, including on resume.
func externalBlock(job protocol.Job, owner int) []protocol.Step {
	if owner < 0 || owner >= len(job.Steps) || job.Steps[owner].Action != "handoff" {
		return nil
	}
	var group []protocol.Step
	targets := map[string]bool{}
	manual := markerID(job, job.Steps[owner].Target)
	if manual == "" {
		return nil
	}
	targets[manual] = true
	results := map[string]bool{}
	surface := ""
	for _, s := range job.Steps[owner+1:] {
		if s.ExternalCompletion == nil {
			break
		}
		target := markerID(job, s.Target)
		anchor := markerID(job, s.ExternalCompletion.Surface)
		if len(group) >= 3 || s.Action != "tap" || s.After == nil || s.ExternalCompletion.Mode != "state-only" || anchor == "" || target == "" || (surface != "" && surface != anchor) {
			return nil
		}
		result := markerID(job, *s.After)
		if result == "" || result == anchor || results[result] || target == anchor {
			return nil
		}
		surface = anchor
		targets[target] = true
		results[result] = true
		group = append(group, s)
	}
	for proof := range results {
		if targets[proof] {
			return nil
		}
	}
	return group
}

func (b *externalBaseline) validFor(a protocol.Assignment) bool {
	if b == nil {
		return true
	}
	if b.RunID != a.Job.RunID || b.Hardware != a.HardwareHash || len(b.Missing) > 3 {
		return false
	}
	for i, step := range a.Job.Steps {
		if step.ID != b.WaitStep {
			continue
		}
		group := externalBlock(a.Job, i)
		if len(group) == 0 {
			return false
		}
		valid := map[string]bool{}
		for _, s := range group {
			valid[s.ID] = true
		}
		for _, id := range b.Missing {
			if !valid[id] {
				return false
			}
			delete(valid, id)
		}
		return true
	}
	return false
}

func markerExpectedText(job protocol.Job, step protocol.Step) *string {
	for i, s := range job.Steps {
		if s.ID != step.ID || i+1 >= len(job.Steps) {
			continue
		}
		next := job.Steps[i+1]
		if next.Action == "assertText" && markerID(job, next.Target) == markerID(job, *step.After) {
			return next.ExpectedText
		}
		break
	}
	return nil
}

func clearMarkerScreen(ctx context.Context, session Session, app string) (bool, error) {
	locker, ok := session.(interface {
		IsLocked(context.Context) (bool, error)
	})
	if !ok {
		return false, nil
	}
	var alert *Alert
	var err error
	switch ui := session.(type) {
	case interface {
		HandoffAlert(context.Context) (*Alert, error)
	}:
		alert, err = ui.HandoffAlert(ctx)
	case alertSession:
		alert, err = ui.CurrentAlert(ctx)
	default:
		return false, nil
	}
	if err != nil || alert != nil {
		return false, err
	}
	if err := verifyForeground(ctx, session, app); err != nil {
		return false, err
	}
	locked, err := locker.IsLocked(ctx)
	return !locked, err
}

type markerState byte

const (
	unknownMarker markerState = iota
	missingMarker
	visibleMarker
)

// Android can sample signed native IDs from one hierarchy so separate calls
// cannot combine markers from different views. Other drivers bracket each read.
type stateMarkerReader interface {
	StateMarkerFrame(context.Context, []protocol.Locator) ([][]Element, error)
}

func markerFrame(ctx context.Context, session Session, j *Journal, locators []protocol.Locator, anchorText *string) ([][]Element, error) {
	return markerFrameWithReader(ctx, session, session, j, locators, anchorText)
}

func markerFrameWithReader(ctx context.Context, session, reader Session, j *Journal, locators []protocol.Locator, anchorText *string) ([][]Element, error) {
	app := j.Assignment.Job.AppID
	if bulk, ok := session.(stateMarkerReader); ok && !slices.ContainsFunc(locators, func(l protocol.Locator) bool { return l.Using != "id" }) {
		return bulk.StateMarkerFrame(ctx, locators)
	}
	if clear, err := clearMarkerScreen(ctx, session, app); err != nil || !clear {
		return nil, err
	}
	parts := make([][]Element, len(locators))
	for i, loc := range locators {
		elements, err := reader.Find(ctx, loc)
		if err != nil {
			return nil, err
		}
		parts[i] = elements
	}
	anchor, err := readProof(ctx, reader, app, locators[0], anchorText, true)
	if err != nil || anchor == nil || len(parts[0]) != 1 || anchor.Ref == "" || anchor.Ref != parts[0][0].Ref {
		return nil, err
	}
	if clear, err := clearMarkerScreen(ctx, session, app); err != nil || !clear {
		return nil, err
	}
	return parts, ctx.Err()
}

func readMarkers(ctx context.Context, session Session, j *Journal, steps []protocol.Step) (map[string]markerState, error) {
	locators := []protocol.Locator{steps[0].ExternalCompletion.Surface}
	for _, step := range steps {
		locators = append(locators, *step.After)
	}
	frame, err := markerFrame(ctx, session, j, locators, nil)
	if err != nil || len(frame) != len(locators) || len(frame[0]) != 1 || !frame[0][0].Visible || frame[0][0].Ref == "" {
		return nil, err
	}
	states := make(map[string]markerState, len(steps))
	refs := map[string]string{}
	for i, step := range steps {
		items := frame[i+1]
		if len(items) == 0 {
			states[step.ID] = missingMarker
			continue
		}
		if len(items) != 1 || !items[0].Visible || items[0].Ref == "" || items[0].Ref == frame[0][0].Ref {
			continue
		}
		if other, exists := refs[items[0].Ref]; exists {
			states[other], states[step.ID] = unknownMarker, unknownMarker
			continue
		}
		refs[items[0].Ref] = step.ID
		expected := markerExpectedText(j.Assignment.Job, step)
		if expected == nil || *expected == items[0].Text {
			states[step.ID] = visibleMarker
		}
	}
	return states, ctx.Err()
}

func (e Executor) captureExternalBaseline(ctx context.Context, session Session, j *Journal, waitStep protocol.Step) error {
	job := j.Assignment.Job
	steps := externalBlock(job, j.Checkpoint)
	if len(steps) == 0 {
		return nil
	}
	if b := j.ExternalBaseline; b != nil && b.RunID == job.RunID && b.Hardware == j.Assignment.HardwareHash && b.WaitStep == waitStep.ID {
		return nil
	}
	b := externalBaseline{RunID: job.RunID, Hardware: j.Assignment.HardwareHash, WaitStep: waitStep.ID}
	// An existing request may already have been acted upon. Never backfill its baseline.
	if j.HandoffID == "" {
		window, stop := context.WithDeadline(ctx, time.UnixMilli(j.HandoffUntil))
		var times verificationTimes
		states, err := times.markers(window, session, j, waitStep, steps, "人工前取样")
		stop()
		if logErr := times.publish(e, j, waitStep.ID); logErr != nil {
			return logErr
		}
		if ctx.Err() != nil || errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) {
			return errors.Join(ctx.Err(), err)
		}
		for _, s := range steps {
			if states[s.ID] == missingMarker {
				b.Missing = append(b.Missing, s.ID)
			}
		}
	}
	j.ExternalBaseline = &b
	return e.Store.Save(j)
}

func (e Executor) externalStepCompleted(ctx context.Context, session Session, j *Journal, step protocol.Step) (verified bool, resultErr error) {
	if step.ExternalCompletion == nil || j.PendingStep != "" || j.HandoffChallenge != "" {
		return false, nil
	}
	owner := j.Checkpoint - 1
	for owner >= 0 && j.Assignment.Job.Steps[owner].ExternalCompletion != nil {
		owner--
	}
	group := externalBlock(j.Assignment.Job, owner)
	b := j.ExternalBaseline
	if len(group) == 0 || b == nil || b.RunID != j.Assignment.Job.RunID || b.Hardware != j.Assignment.HardwareHash || b.WaitStep != j.Assignment.Job.Steps[owner].ID || !slices.Contains(b.Missing, step.ID) {
		return false, errExternalEvidence
	}
	var times verificationTimes
	defer func() {
		if err := times.publish(e, j, step.ID); err != nil {
			verified, resultErr = false, errors.Join(resultErr, err)
		}
	}()
	states, err := times.markers(ctx, session, j, step, group, "人工后首次读取")
	if errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) {
		return false, err
	}
	if err != nil {
		return false, errExternalEvidence
	}
	switch states[step.ID] {
	case visibleMarker:
		// A person can navigate or change a value between our first observation and its receipt.
		fresh, err := times.markers(ctx, session, j, step, group, "人工后再次读取")
		if errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost) {
			return false, err
		}
		if err == nil && fresh[step.ID] == visibleMarker {
			return true, nil
		}
	case missingMarker:
		if step.RepeatSafe {
			return false, nil
		}
	}
	return false, errExternalEvidence
}
