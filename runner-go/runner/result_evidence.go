package runner

import (
	"context"
	"strconv"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

func canCaptureDocument(job protocol.Job, step protocol.Step) bool {
	request := job.PublicDocumentScreenshot
	if request == nil || request.StartText == "" || request.EndText == "" || request.StartText == request.EndText ||
		job.BuildCheckOnly || len(job.Steps) == 0 || job.Steps[len(job.Steps)-1].ID != step.ID {
		return false
	}
	return step.Action == "assertVisible" || step.Action == "assertText" || step.Action == "wait" ||
		(step.Action == "tap" && step.Purpose == "navigation" && step.After != nil && !step.RepeatSafe && step.ExternalCompletion == nil)
}

// Successful cases only gain new evidence if the requested public page is still
// visible. A late screenshot must not capture a different page after the assertion.
func checkDocumentPage(ctx context.Context, session Session, job protocol.Job) error {
	if err := verifyForeground(ctx, session, job.AppID); err != nil {
		return err
	}
	lock, ok := session.(interface {
		IsLocked(context.Context) (bool, error)
	})
	if !ok {
		return ErrUIUnavailable
	}
	if locked, err := lock.IsLocked(ctx); err != nil || locked {
		return ErrUIUnavailable
	}
	alerts, ok := session.(alertSession)
	if !ok {
		return ErrUIUnavailable
	}
	if alert, err := alerts.CurrentAlert(ctx); err != nil || alert != nil {
		return ErrUIUnavailable
	}
	start := job.PublicDocumentScreenshot.StartText
	locator := protocol.Locator{Using: "accessibility id", Value: start}
	if job.Platform == protocol.Android {
		label := strconv.Quote(start)
		locator = protocol.Locator{Using: "-android uiautomator", Value: "new UiSelector().text(" + label + ");new UiSelector().description(" + label + ")"}
	}
	elements, err := session.Find(ctx, locator)
	if err != nil {
		return err
	}
	for _, element := range elements {
		if element.Visible {
			return nil
		}
	}
	return ErrUIUnavailable
}

func captureResultEvidence(ctx context.Context, session Session, job protocol.Job, step protocol.Step, result *protocol.Result, allowDocument bool) {
	document := allowDocument && canCaptureDocument(job, step)
	timeout := 4 * time.Second
	if document {
		timeout = 10 * time.Second
	}
	snapshot, stop := context.WithTimeout(ctx, timeout)
	var original []byte
	if result.Verdict == "passed" {
		if document {
			original, _ = captureScoped(snapshot, session, func(c context.Context) error { return checkDocumentPage(c, session, job) })
		}
	} else {
		original, _ = scopedScreenshot(snapshot, session, job.AppID)
	}
	stop()
	if len(original) == 0 {
		return
	}
	result.Screenshot = original
	if job.PublicDocumentScreenshot == nil {
		return
	}
	result.ScreenshotScope = "viewport"
	if document {
		request := job.PublicDocumentScreenshot
		if full, ok := captureDocument(ctx, session, job.AppID, request.StartText, request.EndText, original); ok {
			result.Screenshot, result.ScreenshotScope = full, "document"
		}
	}
}
