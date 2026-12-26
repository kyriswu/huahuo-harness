package ios

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"huahuo.dev/harness/runner/internal/goalmedia"
	"huahuo.dev/harness/runner/protocol"
)

var elapsedLabel = regexp.MustCompile("^录音时长 [0-9]{1,3}:[0-5][0-9]$")

func isRecordingTimer(label string) bool {
	title, repeat, _ := strings.Cut(label, "\n")
	return elapsedLabel.MatchString(title) && (repeat == "" || repeat == strings.TrimPrefix(title, "录音时长 "))
}

var recordStart = regexp.MustCompile("^外录(\\n录下现场声音)?$")

func (s *Session) GoalRecordingSource(dir string) { s.goalSoundDir = dir }

// Resolve through the native tree. The active capsule is the only place
// where an otherwise generic "完成" may stop and save this recording.
func (s *Session) recordingFrame(ctx context.Context) ([]protocol.GoalControl, error) {
	if app, err := s.Foreground(ctx); err != nil || app != s.appID {
		return nil, ErrAppNotForeground
	}
	raw, err := s.HandoffSource(ctx)
	if err != nil {
		return nil, err
	}
	return goalControls(raw, s.appID)
}

func uniqueControl(items []protocol.GoalControl, match func(string) bool) (protocol.GoalControl, bool) {
	var found protocol.GoalControl
	for _, c := range items {
		if c.Disabled || !match(c.Label) {
			continue
		}
		if found.Label != "" {
			return protocol.GoalControl{}, false
		}
		found = c
	}
	return found, found.Label != ""
}

func (s *Session) recordTap(ctx context.Context, c protocol.GoalControl) error {
	if isRecordingTimer(c.Label) {
		refs, err := s.FindAll(ctx, "-ios predicate string", "visible == 1 AND enabled == 1 AND label BEGINSWITH '录音时长 '")
		if err != nil || len(refs) != 1 {
			return errGoalTarget
		}
		if err := s.confirmGoalTarget(ctx, refs[0], c); err != nil {
			return err
		}
		return s.Tap(ctx, refs[0])
	}
	if strings.Contains(c.Label, "\n") {
		refs, err := s.FindAll(ctx, "accessibility id", c.Label)
		if err != nil || len(refs) != 1 {
			return errGoalTarget
		}
		if err := s.confirmGoalTarget(ctx, refs[0], c); err != nil {
			return err
		}
		return s.Tap(ctx, refs[0])
	}
	return s.tapLive(ctx, c, c.Label)
}

func (s *Session) recordingButton(ctx context.Context, label string) (protocol.GoalControl, error) {
	expanded := false
	for ctx.Err() == nil {
		items, err := s.recordingFrame(ctx)
		if err == nil {
			timer, ok := uniqueControl(items, isRecordingTimer)
			if ok {
				c, ok := uniqueControl(items, func(v string) bool { return v == label })
				if ok && c.Bounds[0] >= timer.Bounds[0] && c.Bounds[1] < timer.Bounds[3] && c.Bounds[3] > timer.Bounds[1] {
					return c, nil
				}
				if !expanded && (label == "暂停录音" || label == "完成") && timer.Bounds[2]-timer.Bounds[0] < 150 {
					expanded = true
					if err := s.recordTap(ctx, timer); err != nil {
						return c, err
					}
				}
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(150 * time.Millisecond):
		}
	}
	return protocol.GoalControl{}, errGoalTarget
}

func (s *Session) runRecording(ctx context.Context, c protocol.GoalControl) (string, error) {
	if s.goalSoundDir == "" {
		return "", errGoalTarget
	}
	before, err := s.recordingFrame(ctx)
	if err != nil {
		return "", err
	}
	start, ok := uniqueControl(before, recordStart.MatchString)
	if !ok || start.Bounds != c.Bounds {
		return "", errGoalTarget
	}
	for _, item := range before {
		if strings.HasPrefix(item.Label, "录音时长 ") {
			return "", errGoalTarget
		}
	}
	// Calibrate the same acoustic path before touching the microphone on the phone.
	calibration, err := goalmedia.Calibrate(ctx, s.goalSoundDir)
	if err != nil {
		return "", err
	}
	if calibration.Markers != "ABC" && ctx.Err() == nil {
		calibration, err = goalmedia.Calibrate(ctx, s.goalSoundDir)
		if err != nil {
			return "", err
		}
	}
	if calibration.Markers != "ABC" {
		return "", errors.New("自检未识别三段音源")
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	record, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	started := time.Now()
	startErr := s.recordTap(record, start)
	var probeErr error
	if startErr == nil {
		probeErr = s.exerciseRecording(record)
	}
	// Stop locally even if the model, the lease or the start response was lost.
	return s.stopRecording(ctx, started, startErr == nil && probeErr == nil)
}

func (s *Session) stopRecording(ctx context.Context, started time.Time, probed bool) (string, error) {
	stop, done := context.WithTimeout(context.WithoutCancel(ctx), 12*time.Second)
	defer done()
	finish, err := s.recordingButton(stop, "完成")
	elapsed := time.Since(started)
	if err != nil || s.recordTap(stop, finish) != nil {
		return "stopUnconfirmed", errGoalTarget
	}
	for stop.Err() == nil {
		frame, err := s.recordingFrame(stop)
		if err == nil {
			active := false
			for _, item := range frame {
				if strings.HasPrefix(item.Label, "录音时长 ") {
					active = true
					break
				}
			}
			if !active && len(frame) > 0 {
				if !probed {
					return "recordingStopped", nil
				}
				if ctx.Err() == nil && s.goalAudioBaseline != nil {
					if event := s.replayNewAudio(ctx, elapsed); event != "" {
						return event, nil
					}
				}
				return "recordingProbed", nil
			}
		}
		select {
		case <-stop.Done():
		case <-time.After(200 * time.Millisecond):
		}
	}
	return "stopUnconfirmed", errGoalTarget
}

func (s *Session) exerciseRecording(ctx context.Context) error {
	for i, label := range []string{"暂停录音", "继续录音", "暂停录音"} {
		button, err := s.recordingButton(ctx, label)
		if err != nil {
			return err
		}
		if err := goalmedia.Play(ctx, s.goalSoundDir, i); err != nil {
			return err
		}
		if i != 2 {
			if err := s.recordTap(ctx, button); err != nil {
				return err
			}
		}
	}
	return nil
}

// Replay a single known test asset. The caller supplies the observed duration
// only after identifying the asset on the local device. Never select by order.
func (s *Session) GoalPlayback(ctx context.Context, duration string) (goalmedia.Playback, error) {
	return s.playback(ctx, duration, 6)
}
func (s *Session) playback(ctx context.Context, duration string, seconds int) (goalmedia.Playback, error) {
	if !regexp.MustCompile("^[0-9]{2}:[0-5][0-9]$").MatchString(duration) {
		return goalmedia.Playback{}, errGoalTarget
	}
	query := "type == 'XCUIElementTypeButton' AND enabled == 1 AND visible == 1 AND hittable == 1 AND label == '播放录音' AND value == '" + duration + "'"
	refs, err := s.FindAll(ctx, "-ios predicate string", query)
	if err != nil || len(refs) != 1 {
		return goalmedia.Playback{}, errGoalTarget
	}
	bounds, err := s.goalBounds(ctx, refs[0])
	if err != nil {
		return goalmedia.Playback{}, err
	}
	target := protocol.GoalControl{Kind: "Button", Bounds: bounds}
	if err := s.confirmGoalTarget(ctx, refs[0], target); err != nil {
		return goalmedia.Playback{}, err
	}
	started := false
	var playing bool
	result, err := goalmedia.Listen(ctx, seconds, func() error {
		matches, e := s.FindAll(ctx, "-ios predicate string", query)
		if e != nil || len(matches) != 1 || matches[0] != refs[0] {
			return errGoalTarget
		}
		if err := s.confirmGoalTarget(ctx, refs[0], target); err != nil {
			return err
		}
		started = true
		if err := s.Tap(ctx, refs[0]); err != nil {
			return err
		}
		for i := 0; i < 3; i++ {
			if _, e := s.goalLiveRef(ctx, target, "停止播放"); e == nil {
				playing = true
				break
			}
			if ctx.Err() != nil {
				break
			}
			time.Sleep(220 * time.Millisecond)
		}
		return nil
	})
	result.Playing = playing
	if !started {
		return result, err
	}
	stop, cancel := context.WithTimeout(context.WithoutCancel(ctx), 8*time.Second)
	defer cancel()
	if _, e := s.goalLiveRef(stop, target, "停止播放"); e == nil {
		if e = s.tapLive(stop, target, "停止播放"); e != nil {
			return result, e
		}
		result.Playing = true
	}
	if _, e := s.goalLiveRef(stop, target, "播放录音"); e != nil {
		return result, errGoalTarget
	}
	return result, err
}

func (s *Session) audioList(ctx context.Context) (map[string]int, error) {
	refs, err := s.FindAll(ctx, "-ios predicate string", "visible == 1 AND enabled == 1 AND label == '播放录音'")
	if err != nil {
		return nil, err
	}
	counts := map[string]int{}
	for _, ref := range refs {
		value, err := documentGet[string](ctx, s, "/element/"+ref+"/attribute/value")
		if err != nil {
			return nil, err
		}
		counts[value]++
	}
	return counts, nil
}

func newRecording(before, after map[string]int, elapsed time.Duration) string {
	if before == nil || after == nil {
		return ""
	}
	var found string
	for v, count := range after {
		if count == before[v] {
			continue
		}
		if count != 1 || before[v] != 0 || found != "" || !regexp.MustCompile("^[0-9]{2}:[0-5][0-9]$").MatchString(v) {
			return ""
		}
		minutes, _ := strconv.Atoi(v[:2])
		seconds, _ := strconv.Atoi(v[3:])
		length := time.Duration(minutes*60+seconds) * time.Second
		if length < time.Second || length > elapsed+3*time.Second {
			return ""
		}
		found = v
	}
	for v, count := range before {
		if after[v] != count {
			return ""
		}
	}
	return found
}

func (s *Session) replayNewAudio(ctx context.Context, elapsed time.Duration) string {
	scan, cancel := context.WithTimeout(ctx, 9*time.Second)
	defer cancel()
	for scan.Err() == nil {
		after, err := s.audioList(scan)
		if err == nil {
			if duration := newRecording(s.goalAudioBaseline, after, elapsed); duration != "" {
				minutes, _ := strconv.Atoi(duration[:2])
				seconds, _ := strconv.Atoi(duration[3:])
				if minutes > 0 || seconds > 40 {
					return ""
				}
				replay, err := s.playback(ctx, duration, seconds+5)
				if err != nil || !replay.Playing {
					return "replayUnconfirmed"
				}
				if replay.Verified {
					return "replayMarkers"
				}
				if replay.Markers == "ABC" {
					return "replayPauseDifference"
				}
				return "replayUnconfirmed"
			}
		}
		select {
		case <-scan.Done():
		case <-time.After(450 * time.Millisecond):
		}
	}
	return ""
}
