package runner

import (
	"context"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

type documentEvidencePhone struct {
	*recoverySession
}

func (p documentEvidencePhone) IsLocked(context.Context) (bool, error) { return false, nil }

func TestFinalDocumentEvidenceIsOptionalAndNeverChangesTheVerdict(t *testing.T) {
	for _, tc := range []struct {
		name                                string
		request, enabled, anchor, wantImage bool
	}{
		{"requested on a viewport-only phone", true, true, true, true},
		{"screenshots disabled", true, false, true, false},
		{"ordinary test", false, true, true, false},
		{"page changed after assertion", true, true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := journal(step("heading", "assertVisible"))
			run.Assignment.Job.Platform = protocol.IOS
			if tc.request {
				run.Assignment.Job.PublicDocumentScreenshot = &protocol.DocumentScreenshotRequest{StartText: "第一条", EndText: "最后一条"}
			}
			states := map[string]string{"heading": "协议"}
			if tc.anchor {
				states["第一条"] = "第一条"
			}
			raw := fixturePNG(t)
			reads := 0
			phone := documentEvidencePhone{&recoverySession{simulatedSession: simulatedSession{state: states}, foreground: fixtureApp, screenshot: func() ([]byte, error) { reads++; return raw, nil }}}
			result, err := (Executor{Store: recoveryStore(t), Screenshots: tc.enabled}).Execute(context.Background(), phone, &run)
			if err != nil || result == nil || result.Verdict != "passed" || (len(result.Screenshot) > 0) != tc.wantImage ||
				(result.ScreenshotScope == "viewport") != tc.wantImage || (reads != 0) != tc.wantImage || len(phone.taps) > 0 {
				t.Fatalf("result = %+v, error = %v, reads = %d", result, err, reads)
			}
		})
	}
}
