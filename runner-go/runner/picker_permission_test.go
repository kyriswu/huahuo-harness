package runner

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func TestPickerPermissionProbeRequiresNativeOwnedPrompt(t *testing.T) {
	action := step("pick", "tap")
	action.Picker = &protocol.CasePicker{Kind: "photo"}
	action.After = &protocol.Locator{Using: "id", Value: "imported"}
	j := journal(action)
	j.PendingStep, j.PendingTapProof, j.HandoffChallenge = action.ID, true, "picker"
	for _, tc := range []struct {
		platform, foreground, kind, nativeTitle string
		pickerVisible, wantPermission           bool
	}{
		{protocol.Android, fixtureApp, "permission", "", true, true},
		{protocol.Android, fixtureApp, "permission", "", false, true},
		{protocol.Android, fixtureApp, "system", "", true, false},
		{protocol.Android, "another.app", "permission", "", true, false},
		{protocol.IOS, fixtureApp, "", "“Fixture”想访问照片", true, true},
		{protocol.IOS, fixtureApp, "", "", true, false},
	} {
		j.Assignment.Job.Platform = tc.platform
		p := &surfacePhone{}
		p.foreground, p.pickerVisible, p.prompt = tc.foreground, tc.pickerVisible, tc.nativeTitle
		p.alert = &Alert{Kind: tc.kind, Text: "允许读取照片吗？", Buttons: []string{"不允许", "允许"}}
		done, err := challengeCleared(t.Context(), p, &j, true, nil, nil)
		var challenge *HumanChallenge
		permission := errors.As(err, &challenge) && challenge.Kind == "permission"
		if done || permission != tc.wantPermission || p.picked != "" || p.clicks != 0 || len(p.taps) != 0 {
			t.Fatalf("%+v: done=%t err=%v", tc, done, err)
		}
	}
}

func TestPickerPermissionHandoffKeepsOriginalImport(t *testing.T) {
	for _, scenario := range []string{"complete", "blocked at open", "blocked at recheck", "blocked while replacing"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				action := step("open", "tap")
				action.Picker = &protocol.CasePicker{Kind: "file", Label: "sample.txt"}
				action.After = &protocol.Locator{Using: "id", Value: "imported"}
				j := journal(action, step("imported", "assertVisible"))
				p := &surfacePhone{}
				p.foreground, p.matches = fixtureApp, 2
				p.state = map[string]string{"open": "选择文件"}
				p.tap = func(context.Context, string) error { p.pickerVisible = true; return nil }
				start := time.Now()
				const permission = "4c33bbff-76d6-4961-9505-ca000b375afe"
				const pickerAgain = "9aab07c2-6365-456a-96fe-e0d8acaed724"
				var phases []string
				var deadline int64
				opens := 0
				e := Executor{Store: recoveryStore(t)}
				e.Handoff = func(_ context.Context, _ string, mode string) (protocol.Handoff, int64, error) {
					h, now := challengeReceipt(&j, mode)
					if deadline == 0 {
						deadline = j.HandoffUntil
					}
					if time.Since(start) > 6*time.Second || j.HandoffUntil != deadline || j.PendingStep != action.ID {
						t.Fatalf("lost original step/deadline: mode=%s challenge=%s", mode, j.HandoffChallenge)
					}
					if j.HandoffID == "" {
						phases = append(phases, j.HandoffChallenge)
					}
					switch {
					case j.HandoffChallenge == "picker" && j.HandoffPrevious == "":
						opens++
						if mode == "expire" {
							h.State = "blocked"
						} else if opens >= 2 || scenario == "blocked at open" {
							p.alert = &Alert{Kind: "permission", Buttons: []string{"不允许", "允许"}}
							h.RecheckRevision = 1
							if scenario == "blocked at open" || scenario == "blocked at recheck" {
								h.Reply = &protocol.HandoffReply{Decision: "blocked", Source: "admin"}
							}
						}
					case j.HandoffChallenge == "permission" && j.HandoffPrevious == h.RequestID:
						if scenario == "blocked while replacing" {
							h.State = "blocked" // Cloud returned the declined predecessor.
						} else {
							h.RequestID = permission
							p.alert, p.foreground = nil, "com.android.documentsui"
						}
					case j.HandoffChallenge == "picker" && j.HandoffPrevious == permission:
						h.RequestID = pickerAgain
						p.foreground, p.pickerVisible = fixtureApp, false
						p.state["imported"] = "sample.txt"
					default:
						t.Fatalf("unexpected handoff: %s after %s", j.HandoffChallenge, j.HandoffPrevious)
					}
					return h, now, nil
				}
				result, err := e.Execute(t.Context(), p, &j)
				wantPhases, verdict := []string{"picker"}, "needs-review"
				if scenario == "complete" {
					wantPhases, verdict = []string{"picker", "permission", "picker"}, "passed"
				} else if scenario == "blocked while replacing" {
					wantPhases = []string{"picker", "permission"}
				}
				if err != nil || result == nil || result.Verdict != verdict || !slices.Equal(phases, wantPhases) ||
					(scenario != "complete" && !strings.Contains(result.Message, errHandoffDeclined.Error())) ||
					!slices.Equal(p.taps, []string{"open"}) || p.picked != "" || p.clicks != 0 {
					t.Fatalf("result=%+v err=%v phases=%v taps=%v", result, err, phases, p.taps)
				}
			})
		})
	}
}

func TestPickerWaitDetectsLatePermissionWithoutAnAlertReadEveryPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		action := step("open", "tap")
		action.Picker = &protocol.CasePicker{Kind: "file"}
		action.After = &protocol.Locator{Using: "id", Value: "imported"}
		j := journal(action)
		j.PendingStep, j.PendingTapProof, j.HandoffChallenge = action.ID, true, "picker"
		p := &surfacePhone{}
		p.foreground, p.pickerVisible = fixtureApp, true
		start := time.Now()
		reads := 0
		p.readAlert = func() *Alert {
			reads++
			if time.Since(start) >= 8*time.Second {
				return &Alert{Kind: "permission"}
			}
			return nil
		}
		e := Executor{Store: recoveryStore(t), Handoff: func(_ context.Context, _, mode string) (protocol.Handoff, int64, error) {
			h, now := challengeReceipt(&j, mode)
			return h, now, nil
		}}
		ctx, stop := context.WithTimeout(t.Context(), 65*time.Second)
		defer stop()
		err := e.handoff(ctx, p, &j, action)
		var next *HumanChallenge
		if !errors.As(err, &next) || next.Kind != "permission" || reads != 2 || len(p.taps) != 0 {
			t.Fatalf("err=%v alert reads=%d taps=%v", err, reads, p.taps)
		}
	})
}
