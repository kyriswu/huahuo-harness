package ios

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func TestGoalPickerRedactsAllUnregisteredThumbnails(t *testing.T) {
	s := Session{}
	controls := []protocol.GoalControl{{Kind: "Button", Label: "返回", Tap: true}, {Kind: "StaticText", Label: "照片 1", Tap: true}, {Kind: "Other", Label: "私人相册", Tap: true}, {Kind: "Button", Label: "拍照", Tap: true}}
	got, matched, err := s.goalMedia(t.Context(), "", controls)
	if err != nil || !matched || len(got) != 2 || got[0].Role != "dismiss" || got[1].Role != "camera" {
		t.Fatal(got, err)
	}
}

func TestGoalFixtureRecheckedAtTap(t *testing.T) {
	png := []byte("test-cell")
	digest := sha256.Sum256(png)
	clicks := 0
	d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		switch strings.TrimPrefix(r.URL.Path, "/session/unit") {
		case "/elements":
			sendWDA(w, 200, `{"value":[{"ELEMENT":"one"}]}`)
		case "/element/one/rect":
			sendWDA(w, 200, `{"value":{"x":1,"y":2,"width":30,"height":30}}`)
		case "/element/one/screenshot":
			sendWDA(w, 200, fmt.Sprintf(`{"value":"%s"}`, base64.StdEncoding.EncodeToString(png)))
		case "/alert/text":
			sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
		case "/wda/activeAppInfo":
			sendWDA(w, 200, `{"value":{"bundleId":"app.test"}}`)
		case "/element/one/click":
			clicks++
			sendWDA(w, 200, `{"value":null}`)
		default:
			t.Fatal("unexpected WDA request", r.URL.Path)
		}
	})
	s := Session{ID: "unit", appID: "app.test", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
	s.GoalFixture(hex.EncodeToString(digest[:]))
	c := protocol.GoalControl{Kind: "StaticText", Label: "照片 1", Bounds: [4]int{1, 2, 31, 32}}
	choices, _, err := s.goalMedia(t.Context(), "", []protocol.GoalControl{c})
	if err != nil || len(choices) != 1 || choices[0].Role != "fixture" || choices[0].Label == c.Label {
		t.Fatal(choices, err)
	}
	if s.GoalTap(t.Context(), choices[0]) != nil || clicks != 1 {
		t.Fatal("expected one selection")
	}
	png = []byte("reordered")
	if s.GoalTap(t.Context(), choices[0]) == nil || clicks != 1 {
		t.Fatal("selected changed content")
	}
}

func TestGoalAudioStopsBeforeReturningToPlanner(t *testing.T) {
	for _, tc := range []struct{ start, stop, role, event string }{
		{"语音输入", "结束听写", "dictate", "dictationStopped"},
		{"开始录音", "停止录音", "record", "recordingStopped"},
	} {
		t.Run(tc.role, func(t *testing.T) {
			clicks := 0
			d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
				switch strings.TrimPrefix(r.URL.Path, "/session/unit") {
				case "/elements":
					var query map[string]string
					if json.NewDecoder(r.Body).Decode(&query) != nil {
						t.Fatal("query")
					}
					label := tc.start
					if clicks == 1 {
						label = tc.stop
					}
					if !strings.Contains(query["value"], "label == '"+label+"'") {
						t.Fatal(query, label)
					}
					sendWDA(w, 200, `{"value":[{"ELEMENT":"one"}]}`)
				case "/element/one/rect":
					sendWDA(w, 200, `{"value":{"x":1,"y":2,"width":30,"height":30}}`)
				case "/alert/text":
					sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
				case "/wda/activeAppInfo":
					sendWDA(w, 200, `{"value":{"bundleId":"app.test"}}`)
				case "/element/one/click":
					clicks++
					sendWDA(w, 200, `{"value":null}`)
				default:
					t.Fatal("unexpected WDA request", r.URL.Path)
				}
			})
			s := Session{ID: "unit", appID: "app.test", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
			c := protocol.GoalControl{Kind: "Button", Label: tc.start, Role: tc.role, Tap: true, Bounds: [4]int{1, 2, 31, 32}}
			event, e := s.GoalAudio(t.Context(), c)
			if e != nil || event != tc.event || clicks != 2 {
				t.Fatal(event, e, clicks)
			}
		})
	}
}

func TestGoalRecordingTimerRejectsMismatchedReadings(t *testing.T) {
	for _, tc := range []struct {
		label string
		valid bool
	}{
		{"录音时长 00:43\n00:43", true}, {"录音时长 00:14", true},
		{"录音时长 00:43\n00:42", false}, {"录音时长 00:61", false}, {"00:43", false},
	} {
		if isRecordingTimer(tc.label) != tc.valid {
			t.Fatal(tc.label)
		}
	}
}

func TestGoalProtectedPlaybackRequiresOneNewAsset(t *testing.T) {
	before := map[string]int{"00:42": 1}
	if newRecording(before, map[string]int{"00:42": 1, "00:07": 1}, 10*time.Second) != "00:07" {
		t.Fatal("lost new asset")
	}
	for _, after := range []map[string]int{{"00:42": 2}, {"00:42": 1, "00:07": 2}, {"00:42": 1, "00:05": 1, "00:07": 1}, {"00:07": 1}} {
		if newRecording(before, after, 10*time.Second) != "" {
			t.Fatal("unsafe replay")
		}
	}
}

func TestGoalDismissPointUsesUncoveredMargin(t *testing.T) {
	overlay := protocol.GoalControl{Bounds: [4]int{0, 0, 414, 896}}
	content := []protocol.GoalControl{overlay, {Bounds: [4]int{10, 78, 300, 124}}, {Bounds: [4]int{10, 148, 300, 272}}, {Bounds: [4]int{10, 304, 300, 360}}}
	x, _, ok := dismissPoint(overlay, content)
	if !ok || x <= 332 {
		t.Fatal("drawer")
	}
	if _, _, ok := dismissPoint(overlay, append(content, protocol.GoalControl{Bounds: [4]int{0, 1, 414, 895}})); ok {
		t.Fatal("covered")
	}
}

func TestGoalRecordingCleanupAfterCancellation(t *testing.T) {
	stage := 0
	d := directWDA(t, func(w http.ResponseWriter, r *http.Request) {
		switch strings.TrimPrefix(r.URL.Path, "/session/unit") {
		case "/wda/activeAppInfo":
			sendWDA(w, 200, `{"value":{"bundleId":"app.test"}}`)
		case "/source":
			controls := `<XCUIElementTypeButton type="XCUIElementTypeButton" label="首页" enabled="true" visible="true" x="1" y="1" width="60" height="36"/>`
			if stage < 2 {
				x, width := 310, 104
				if stage == 1 {
					x, width = 230, 184
				}
				controls = fmt.Sprintf(`<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="录音时长 00:43&#10;00:43" enabled="true" visible="true" x="%d" y="584" width="%d" height="49"/>`, x, width)
				if stage == 1 {
					controls += `<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="完成" enabled="true" visible="true" x="370" y="596" width="32" height="25"/>`
				}
			}
			xml := `<XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42"><XCUIElementTypeWindow type="XCUIElementTypeWindow">` + controls + `</XCUIElementTypeWindow></XCUIElementTypeApplication>`
			data, _ := json.Marshal(map[string]string{"value": xml})
			sendWDA(w, 200, string(data))
		case "/elements":
			if stage == 0 {
				sendWDA(w, 200, `{"value":[{"ELEMENT":"timer"}]}`)
			} else {
				sendWDA(w, 200, `{"value":[{"ELEMENT":"finish"}]}`)
			}
		case "/alert/text":
			sendWDA(w, 404, `{"value":{"error":"no such alert"}}`)
		case "/element/timer/rect":
			sendWDA(w, 200, `{"value":{"x":310,"y":584,"width":104,"height":49}}`)
		case "/element/finish/rect":
			sendWDA(w, 200, `{"value":{"x":370,"y":596,"width":32,"height":25}}`)
		case "/element/timer/click", "/element/finish/click":
			stage++
			sendWDA(w, 200, `{"value":null}`)
		default:
			t.Fatal("unexpected WDA request", r.URL.Path)
		}
	})
	s := Session{ID: "unit", appID: "app.test", client: &http.Client{Transport: d.transport}, base: fixtureWDA}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	event, err := s.stopRecording(ctx, time.Now(), false)
	if err != nil || event != "recordingStopped" || stage != 2 {
		t.Fatal(event, err, stage)
	}
}
