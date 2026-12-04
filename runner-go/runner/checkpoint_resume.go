package runner

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type checkpointCloud interface {
	ResumeCheckpoint(context.Context, protocol.ResumeCheckpoint) (protocol.ResumeGrant, error)
}

// The journal records an absent postcondition before dispatch. On recovery,
// attemptOriginal can only read that postcondition while PendingStep is set.
func pendingTapReceipt(j *Journal) bool {
	if j.Checkpoint < 0 || j.Checkpoint >= len(j.Assignment.Job.Steps) || !j.PendingTapProof || j.PendingAlert || j.VisualRecovery.Pending || j.HandoffChallenge != "" {
		return false
	}
	step := j.Assignment.Job.Steps[j.Checkpoint]
	return step.Action == "tap" && step.After != nil && j.PendingStep != "" && j.PendingStep == step.ID
}

func readOnlyCheckpoint(j *Journal) bool {
	if j.Result != nil || j.Checkpoint < 0 || j.Checkpoint >= len(j.Assignment.Job.Steps) ||
		j.PendingAlert || j.VisualRecovery.Pending || j.HandoffChallenge != "" || j.HandoffID != "" || j.HandoffUntil != 0 {
		return false
	}
	if j.PendingStep != "" || j.PendingTapProof {
		return pendingTapReceipt(j)
	}
	if unused, err := branchDisposition(j); unused && err == nil {
		return true
	}
	switch j.Assignment.Job.Steps[j.Checkpoint].Action {
	case "branch", "wait", "assertVisible", "assertText":
		return true
	}
	return false
}

func safeCheckpointResume(j *Journal) bool {
	// A verified operator receipt permits settling that exact handoff after rotation.
	// The original action's journal remains intact for the subsequent business assertion.
	if (!readOnlyCheckpoint(j) && j.HandoffProof == nil) || j.DataClear == "started" || j.Result != nil || j.PendingAlert || j.VisualRecovery.Pending || (j.PendingStep != "" && !j.PendingTapProof) {
		return false
	}
	// Reconciliation must never restart installation or clear an app's data.
	job := j.Assignment.Job
	if job.VersionConfig != nil && !j.BuildExecutionStarted {
		return false
	}
	if job.APKID != "" {
		for _, event := range j.Events {
			if event.Kind == "started" {
				return true
			}
		}
		return false
	}
	return true
}

func hasStatus(err error, code int) bool {
	var status *cloud.StatusError
	return errors.As(err, &status) && status.Status == code
}

func lockedScreen(screen *protocol.Screen) bool {
	return screen != nil && screen.ObservedAt > 0 && time.Since(time.UnixMilli(screen.ObservedAt)) < 30*time.Second &&
		(screen.Lock == "locked" || screen.UnlockedSinceBoot != nil && !*screen.UnlockedSinceBoot)
}

const (
	unlockedCheckpointMessage = "手机已重新可访问，从保存的步骤核对现场。"
	windowPendingMessage      = "设备已重新连接，正在等待目标 App 窗口。"
	windowRestoredMessage     = "已读到目标 App 的可见窗口，从保存的步骤继续。"
)

func runningIOSCase(j *Journal) bool {
	if j.Assignment.Job.Platform != protocol.IOS || j.Checkpoint >= len(j.Assignment.Job.Steps) {
		return false
	}
	if j.SessionID != "" || j.Checkpoint > 0 || j.WindowRecoveryUntil != 0 {
		return true
	}
	for _, event := range j.Events {
		if event.Kind == "started" {
			return true
		}
	}
	return false
}

// Repeated lease grants and device rediscovery must not restart the recovery clock.
func startWindowRecovery(j *Journal) {
	if j.WindowRecoveryUntil == 0 {
		j.WindowRecoveryUntil = time.Now().Add(5 * time.Minute).UnixMilli()
		if j.HandoffUntil > 0 && j.HandoffProof == nil {
			j.WindowRecoveryUntil = min(j.WindowRecoveryUntil, j.HandoffUntil)
		}
	}
}

func (s Service) pauseCheckpoint(j *Journal, cause string) error {
	if j.Result != nil || j.PausedFor == cause || j.Checkpoint >= len(j.Assignment.Job.Steps) {
		return nil
	}
	j.PausedFor = cause
	if cause == "disconnected" && runningIOSCase(j) {
		startWindowRecovery(j)
	}
	message := "设备连接中断，已保留当前步骤。"
	step := j.Assignment.Job.Steps[j.Checkpoint].ID
	if cause == "locked" {
		return (Executor{Store: s.Store}).append(j, "warning", step, "检测到手机已锁屏，保留当前步骤，等待解锁。", false)
	}
	return (Executor{Store: s.Store}).failureWarning(j, step, "resume", ErrDeviceDisconnected, message)
}

func (s Service) checkpointRestored(j *Journal, rotated bool) error {
	window := runningIOSCase(j) && (rotated || j.WindowRecoveryUntil != 0 || j.PausedFor == "disconnected" ||
		(j.PausedFor == "" && j.HandoffID == "" && j.HandoffChallenge == ""))
	if j.Checkpoint >= len(j.Assignment.Job.Steps) || (!rotated && (j.PausedFor == "window" || (j.PausedFor == "" && !window))) {
		return nil
	}
	message := "同一台设备已重新连接，从保存的步骤核对现场。"
	if j.PausedFor == "locked" {
		message = unlockedCheckpointMessage
	}
	j.PausedFor = ""
	if window {
		startWindowRecovery(j)
		j.PausedFor = "window"
		message = windowPendingMessage
	}
	if rotated {
		message += "原租约已过期，已重新取得设备独占权。"
		if pendingTapReceipt(j) {
			step := j.Assignment.Job.Steps[j.Checkpoint]
			j.SystemChoiceReadOnly = step.Permission != nil || step.Picker != nil
			message += "上次点击已记录，正在只读核对点击结果。"
		}
	}
	return (Executor{Store: s.Store}).append(j, "recovery", j.Assignment.Job.Steps[j.Checkpoint].ID, message, false)
}

// Ordinary reconnect keeps the token. An expired grant may be replaced only at
// a locally proven read checkpoint, with the server validating its own ledger.
func (s Service) reconnectCheckpoint(ctx context.Context, j *Journal, device protocol.Device) (protocol.LeaseTiming, error) {
	empty := protocol.LeaseTiming{}
	client, canRotate := s.Cloud.(checkpointCloud)
	timing, err := s.Cloud.Reconnect(ctx, j.Assignment.Lease(), j.Assignment.HardwareHash)
	if err == nil {
		if timing.ConnectionID != device.ConnectionID {
			return empty, errors.New("device transport changed while reconnecting")
		}
		j.ResumeID = ""
		return timing, s.checkpointRestored(j, false)
	}
	if !hasStatus(err, 409) || !canRotate || !safeCheckpointResume(j) {
		return empty, err
	}
	if j.ResumeID == "" {
		// A tap may have been observed and journaled just as the cloud went
		// offline. Deliver the original completion receipts before rotation.
		// Re-posts are idempotent by run and event sequence.
		for _, event := range j.Events {
			if event.Kind != "step" {
				continue
			}
			if err := s.Cloud.Event(ctx, j.Assignment.Lease(), event); err != nil {
				if hasStatus(err, 409) {
					break // Let the server arbitrate its current owner and prefix.
				}
				return empty, err
			}
		}
		// Journal the idempotency key before sending. Persist the new lease
		// together with its recovery event before running any device actions.
		var b [16]byte
		if _, err := rand.Read(b[:]); err != nil {
			return empty, err
		}
		b[6] = b[6]&0x0f | 0x40
		b[8] = b[8]&0x3f | 0x80
		j.ResumeID = fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
		if err := s.Store.Save(j); err != nil {
			j.ResumeID = ""
			return empty, err
		}
	}

	grant, err := client.ResumeCheckpoint(ctx, checkpointRequest(j))
	if err != nil {
		if hasStatus(err, 404) || hasStatus(err, 405) || ((pendingTapReceipt(j) || j.HandoffProof != nil) && hasStatus(err, 400)) { // Older servers cannot grant this checkpoint.
			return empty, &cloud.StatusError{Operation: "resume-checkpoint", Status: 409}
		}
		return empty, err
	}
	if !leaseToken.MatchString(grant.LeaseToken) || grant.LeaseToken == j.Assignment.LeaseToken ||
		grant.ConnectionID != device.ConnectionID || grant.ServerTime <= 0 ||
		grant.LeaseExpiresAt <= grant.ServerTime || grant.LeaseExpiresAt-grant.ServerTime > 60_000 {
		return empty, errors.New("invalid checkpoint reconnect grant")
	}
	next := *j
	next.Assignment.LeaseToken, next.Assignment.LeaseExpiresAt, next.Assignment.ConnectionID = grant.LeaseToken, grant.LeaseExpiresAt, grant.ConnectionID
	next.ResumeID = ""
	if err := s.checkpointRestored(&next, true); err != nil {
		return empty, err
	}
	*j = next
	return grant.LeaseTiming, nil
}

func checkpointRequest(j *Journal) protocol.ResumeCheckpoint {
	return protocol.ResumeCheckpoint{Lease: j.Assignment.Lease(), HardwareHash: j.Assignment.HardwareHash,
		ResumeID: j.ResumeID, Checkpoint: j.Checkpoint, StepID: j.Assignment.Job.Steps[j.Checkpoint].ID, VerifyAfterTap: pendingTapReceipt(j), HandoffObservation: j.HandoffProof}
}

// A stale credential may identify its own settled receipt, but must never issue a lease during cleanup.
func (s Service) settleLostCheckpoint(ctx context.Context, j *Journal) (bool, error) {
	client, ok := s.Cloud.(checkpointCloud)
	if !ok || j.ResumeID == "" || j.Checkpoint < 0 || j.Checkpoint >= len(j.Assignment.Job.Steps) {
		return false, nil
	}
	req := checkpointRequest(j)
	req.SettlementOnly = true
	reply, err := client.ResumeCheckpoint(ctx, req)
	if err != nil {
		return false, err
	}
	if !reply.Settled || reply.LeaseToken != "" {
		return false, errors.New("invalid checkpoint settlement receipt")
	}
	next := *j
	if next.Result == nil {
		next.Result = &protocol.Result{Verdict: "needs-review", Message: "云端已结束此任务，本机已停止恢复。"}
	}
	next.CheckpointSettled = true
	if err := s.Store.Save(&next); err != nil {
		return false, err
	}
	*j = next
	return true, nil
}

func (s Service) currentScreenLocked(ctx context.Context, d Driver, device protocol.Device) bool {
	if source, ok := d.(screenDriver); ok {
		read, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		screen, err := source.ReadScreen(read, device)
		return err == nil && lockedScreen(screen)
	}
	return false
}
