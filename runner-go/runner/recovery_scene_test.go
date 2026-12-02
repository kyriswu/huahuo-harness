package runner

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func sceneTestPNG(t *testing.T, height int, marks ...image.Rectangle) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 140, height))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	for _, mark := range marks {
		draw.Draw(img, mark, image.NewUniform(color.Black), image.Point{}, draw.Src)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestRecoverySceneComparesScopeAndMeaningfulAppChanges(t *testing.T) {
	const scope = "run/step/missing-target"
	baseline, err := newRecoveryScene(sceneTestPNG(t, 200), scope)
	if err != nil || !baseline.valid() || len(baseline.Context)+len(baseline.Tiles) > 512 {
		t.Fatalf("invalid or oversized scene: %v", err)
	}
	spinner := image.Rect(55, 88, 65, 98)
	for _, test := range []struct {
		name, key string
		png       []byte
		want      sceneMatch
	}{
		{"stationary", scope, sceneTestPNG(t, 200), knownScene},
		{"clock, home indicator and spinner", scope, sceneTestPNG(t, 200, image.Rect(0, 0, 140, 20), image.Rect(0, 188, 140, 200), spinner), confirmLocalChange},
		{"new page content", scope, sceneTestPNG(t, 200, image.Rect(10, 60, 90, 85)), newScene},
		{"separate control changes", scope, sceneTestPNG(t, 200, spinner, image.Rect(102, 142, 119, 160)), newScene},
		{"new dimensions", scope, sceneTestPNG(t, 190), newScene},
		{"new reported evidence", "run/step/unexpected-alert", sceneTestPNG(t, 200), newScene},
	} {
		t.Run(test.name, func(t *testing.T) {
			current, err := newRecoveryScene(test.png, test.key)
			if err != nil || matchRecoveryScene([]recoveryScene{baseline}, current, nil) != test.want || matchRecoveryScene([]recoveryScene{current}, baseline, nil) != test.want {
				t.Fatalf("expected match=%v, err=%v", test.want, err)
			}
			if test.key != scope && (baseline.Context == current.Context || bytes.Equal(baseline.Tiles, current.Tiles)) {
				t.Fatal("identical pixels from different scopes must not have linkable hashes")
			}
		})
	}
	if _, err := newRecoveryScene([]byte("invalid"), scope); err == nil {
		t.Fatal("invalid screenshot became a remembered scene")
	}
	corrupt := baseline
	corrupt.Tiles = corrupt.Tiles[:len(corrupt.Tiles)-1]
	if corrupt.valid() || matchRecoveryScene([]recoveryScene{baseline, corrupt}, corrupt, nil) != newScene {
		t.Fatal("partial journal evidence must not suppress a fresh observation")
	}
}

func TestRecoverySceneResamplesLocalizedChange(t *testing.T) {
	initial := sceneTestPNG(t, 200)
	local := sceneTestPNG(t, 200, image.Rect(45, 80, 55, 90))
	animated := sceneTestPNG(t, 200, image.Rect(48, 81, 58, 91))
	page := sceneTestPNG(t, 200, image.Rect(10, 60, 125, 85))
	for _, tc := range []struct {
		name                    string
		second, third           []byte
		wantCalls, wantCaptures int
		wantErr                 error
	}{
		{"same body", initial, nil, 1, 2, errSeenRecoveryScene},
		{"large new content", page, nil, 2, 2, nil},
		{"small stable control", local, local, 2, 3, nil},
		{"spinner moved", local, animated, 1, 3, errSeenRecoveryScene},
		{"spinner disappeared", local, initial, 1, 3, errSeenRecoveryScene},
		{"transition to new page", local, page, 2, 3, nil},
		{"disconnected during resample", local, nil, 1, 3, ErrDeviceDisconnected},
	} {
		t.Run(tc.name, func(t *testing.T) {
			phone, j := newNavigationTest(t, protocol.Android, "录音列表")
			captures, calls := 0, 0
			frames := [][]byte{initial, tc.second, tc.third}
			phone.screenshot = func() ([]byte, error) {
				captures++
				if captures > len(frames) {
					t.Fatal("unexpected additional capture")
				}
				next := frames[captures-1]
				if next == nil {
					return nil, ErrDeviceDisconnected
				}
				return next, nil
			}
			e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
				calls++
				if !bytes.Equal(frames[captures-1], request.Screenshot) {
					t.Fatal("outdated evidence sent to vision")
				}
				return protocol.VisionAssessment{Decision: "wait"}, nil
			}}
			r := stepRecovery{executor: e, journal: &j, step: j.Assignment.Job.Steps[0], session: phone}
			if _, err := r.assess(t.Context(), "missing-target", nil); err != nil {
				t.Fatal(err)
			}
			_, err := r.assess(t.Context(), "missing-target", nil)
			if !errors.Is(err, tc.wantErr) || calls != tc.wantCalls || captures != tc.wantCaptures || len(phone.taps) != 0 {
				t.Fatalf("error=%v, vision=%d, frames=%d, taps=%v", err, calls, captures, phone.taps)
			}
		})
	}
}

func TestRecoverySceneFeedbackInvalidatesPriorObservations(t *testing.T) {
	phone, j := newNavigationTest(t, protocol.Android, "录音列表")
	white, newPage := sceneTestPNG(t, 200), sceneTestPNG(t, 200, image.Rect(10, 60, 125, 85))
	frames := [][]byte{white, newPage, white}
	captures, calls := 0, 0
	phone.screenshot = func() ([]byte, error) {
		captures++
		if captures > len(frames) {
			t.Fatal("unexpected screenshot")
		}
		return frames[captures-1], nil
	}
	e := Executor{Store: recoveryStore(t), Vision: func(_ context.Context, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
		calls++
		return protocol.VisionAssessment{Decision: "wait", RecheckIfUnchanged: calls == 2}, nil
	}}
	r := stepRecovery{executor: e, journal: &j, step: j.Assignment.Job.Steps[0], session: phone}
	for i := 1; i <= 3; i++ {
		if _, err := r.assess(t.Context(), "missing-target", nil); err != nil {
			t.Fatal(i, err)
		}
		if i == 1 {
			j.VisualRecovery.LocalRechecks = 1
		}
		if i == 2 && (len(j.VisualRecovery.Seen) != 0 || j.VisualRecovery.LocalRechecks != 0) {
			t.Fatal("operator feedback did not invalidate all older observations")
		}
	}
	if calls != 3 || captures != 3 || len(phone.taps) != 0 {
		t.Fatalf("calls=%d frames=%d taps=%v", calls, captures, phone.taps)
	}
}
