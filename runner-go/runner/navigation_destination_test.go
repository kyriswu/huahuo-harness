package runner

import (
	"context"
	"errors"
	"io/fs"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type unlockedNavigationPhone struct{ evidencePhone }

func (unlockedNavigationPhone) IsLocked(context.Context) (bool, error) { return false, nil }

const deviceDetailsModel = "Fixture 03"

func newDeviceDetailsTest(t *testing.T, platform string) (unlockedNavigationPhone, Journal) {
	t.Helper()
	phone, j := newNavigationTest(t, platform, "设备详情")
	open, check := step("open-details", "tap"), step("model", "assertText")
	model := deviceDetailsModel
	open.Purpose, open.After, open.TimeoutMs = "navigation", &check.Target, 12
	check.ExpectedText, check.TimeoutMs = &model, 12
	j.Assignment.Job.Steps = []protocol.Step{open, check}
	j.Assignment.Job.Recovery = protocol.Recovery{MaxAttempts: 1, NavigationLabels: []string{phone.label}}
	return unlockedNavigationPhone{evidencePhone{navigationPhone: phone}}, j
}

func TestNavigationDestinationAfterRecoveryError(t *testing.T) {
	const expected = deviceDetailsModel
	for _, path := range []string{"assessment error", "navigation tap timeout", "resume after disconnect"} {
		for _, tc := range []struct{ name, purpose, model string }{
			{"at destination", "navigation", expected},
			{"wrong model", "navigation", "Fixture 04"},
			{"action requires proof", "", expected},
		} {
			t.Run(path+"/"+tc.name, func(t *testing.T) {
				phone, j := newDeviceDetailsTest(t, protocol.Android)
				j.Assignment.Job.Steps[0].Purpose = tc.purpose
				details, check := j.Assignment.Job.Steps[0], j.Assignment.Job.Steps[1]
				phone.tap = func(context.Context, string) error {
					phone.state[check.ID] = tc.model
					if path == "resume after disconnect" {
						return ErrDeviceDisconnected
					}
					return context.DeadlineExceeded
				}
				requests := 0
				e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
					requests++
					if path == "assessment error" {
						phone.state[check.ID] = tc.model
						return protocol.VisionAssessment{}, errors.New("model unavailable")
					}
					return protocol.VisionAssessment{Decision: "navigate", TargetText: phone.label}, nil
				}}
				got, err := e.Execute(t.Context(), phone, &j)
				if path == "resume after disconnect" {
					if !errors.Is(err, ErrDeviceDisconnected) || got != nil {
						t.Fatalf("first result=%+v err=%v", got, err)
					}
					saved, loadErr := e.Store.Load()
					if loadErr != nil || len(saved) != 1 || !saved[0].VisualRecovery.Pending {
						t.Fatalf("pending navigation not persisted: %+v err=%v", saved, loadErr)
					}
					j = saved[0]
					got, err = e.Execute(t.Context(), phone, &j)
				}
				want := "needs-review"
				wantTaps := []string{"nav"}
				if path == "assessment error" {
					want, wantTaps = "blocked", nil
				}
				if tc.purpose == "navigation" && tc.model == expected {
					want = "passed"
				}
				if err != nil || got == nil || got.Verdict != want || requests != 1 || !slices.Equal(phone.taps, wantTaps) {
					t.Fatalf("result=%+v err=%v requests=%d taps=%v; want %s and taps %v", got, err, requests, phone.taps, want, wantTaps)
				}
				if want == "passed" {
					if j.Checkpoint != 2 {
						t.Fatalf("model assertion did not run: %+v", j.Events)
					}
					for _, event := range j.Events {
						if event.StepID == details.ID && event.Kind == "step" && (event.RecoveryReceipt != nil || event.Message != errNavigationAlreadyOpen.Error()) {
							t.Fatalf("incorrect receipt for unacknowledged navigation: %+v", event)
						}
					}
				}
			})
		}
	}
}

func TestDestinationAppearsDuringFinalEntryRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		phone, j := newDeviceDetailsTest(t, protocol.Android)
		var arrives time.Time
		phone.read = func(ctx context.Context, target protocol.Locator) ([]Element, error) {
			if !arrives.IsZero() && !time.Now().Before(arrives) {
				phone.state["model"] = deviceDetailsModel
			}
			return phone.navigationPhone.Find(ctx, target)
		}
		e := Executor{Store: recoveryStore(t), Vision: func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
			arrives = time.Now().Add(5 * time.Millisecond)
			return protocol.VisionAssessment{Decision: "report"}, nil
		}}
		result, err := e.Execute(t.Context(), phone, &j)
		if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 2 || len(phone.taps) != 0 {
			t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v", result, err, j.Checkpoint, phone.taps)
		}
	})
}

func TestDestinationCannotSupersedeRecoveryFailure(t *testing.T) {
	for _, want := range []error{fs.ErrNotExist, ErrDeviceDisconnected, ErrSessionLost, context.Canceled} {
		t.Run(want.Error(), func(t *testing.T) {
			phone, j := newDeviceDetailsTest(t, protocol.Android)
			store := recoveryStore(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			phone.read = func(c context.Context, target protocol.Locator) ([]Element, error) {
				if target.Value == "model" && phone.state["model"] != "" && want != fs.ErrNotExist {
					if want == context.Canceled {
						cancel()
					} else {
						return nil, want
					}
				}
				return phone.navigationPhone.Find(c, target)
			}
			r := stepRecovery{journal: &j, step: j.Assignment.Job.Steps[0], session: phone, executor: Executor{Store: store}}
			r.executor.Vision = func(context.Context, protocol.VisionRequest) (protocol.VisionAssessment, error) {
				phone.state["model"] = deviceDetailsModel
				if want == fs.ErrNotExist {
					store.dir += "/missing-directory"
				}
				return protocol.VisionAssessment{}, errors.New("model unavailable")
			}
			_, err := r.findInApp(ctx, 12*time.Millisecond, nil, true)
			if !errors.Is(err, want) || len(phone.taps) != 0 {
				t.Fatalf("err=%v taps=%v", err, phone.taps)
			}
		})
	}
}

type arrivingDuringReadability struct{ unlockedNavigationPhone }

func (p arrivingDuringReadability) CheckReadablePage(context.Context) error {
	p.state["model"] = deviceDetailsModel
	return nil
}

func TestNavigationRechecksDestinationAfterPageReadability(t *testing.T) {
	phone, j := newDeviceDetailsTest(t, protocol.IOS)
	result, err := (Executor{Store: recoveryStore(t)}).Execute(t.Context(), arrivingDuringReadability{phone}, &j)
	if err != nil || result == nil || result.Verdict != "passed" || j.Checkpoint != 2 || len(phone.taps) != 0 {
		t.Fatalf("result=%+v err=%v checkpoint=%d taps=%v", result, err, j.Checkpoint, phone.taps)
	}
}
