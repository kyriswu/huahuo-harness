package runner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

type Cloud interface {
	Heartbeat(context.Context, protocol.Heartbeat) (protocol.HeartbeatReply, error)
	Claim(context.Context, protocol.Claim) (protocol.ClaimReply, error)
	Reconnect(context.Context, protocol.Lease, string) (protocol.LeaseTiming, error)
	Renew(context.Context, protocol.Lease) (protocol.LeaseTiming, error)
	Event(context.Context, protocol.Lease, protocol.Event) error
	Result(context.Context, protocol.Lease, protocol.Result) error
	Handoff(context.Context, protocol.Lease, string, string) (protocol.Handoff, int64, error)
	DownloadAPK(context.Context, protocol.Lease, io.Writer) error
}

type DeviceProbe interface {
	Probe(context.Context, protocol.Device) error
}

type UploadedAPKPreparer interface {
	PrepareUploadedAPK(context.Context, protocol.Device, protocol.Job, bool, func(context.Context) error,
		func(context.Context, io.Writer) error, func(string)) error
}

type Service struct {
	SupportsGoals   bool
	goalHistory     []Journal
	AllowedHardware map[string]bool
	Cloud           Cloud
	Drivers         map[string]Driver
	Store           *JournalStore
	AppIDs          map[string]string
	NodeName        string
	Screenshots     bool
	Vision          bool
	UploadedAPK     UploadedAPKPreparer
	Builds          map[string]VersionBuildPreparer
	UpdateDrain     *UpdateDrain
	awakeStatus     *sync.Map
	screenChanged   <-chan struct{}
	screenSnapshot  func() *protocol.Screen // Assigned to the active physical device only.
	report          *reportProgress         // Owned by the assignment worker until completion.
	claimReceipts   bool
	lastResumeRun   string
	lastRestoreRun  string
	lastReportRun   string
}

func (s Service) Discover(ctx context.Context) ([]protocol.Device, error) {
	devices, _, err := s.inventory(ctx)
	for i := range devices {
		device := &devices[i]
		if source, ok := s.Drivers[device.Platform].(screenDriver); ok && device.Connection == "connected" && device.ID == device.HardwareHash && hardwareHash.MatchString(device.ID) {
			read, stop := context.WithTimeout(ctx, 4*time.Second)
			device.Screen, _ = source.ReadScreen(read, *device)
			stop()
		}
	}
	return devices, err
}

func (s Service) inventory(ctx context.Context) ([]protocol.Device, []string, error) {
	var failedPlatforms []string
	var devices []protocol.Device
	var combined error
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		if driver := s.Drivers[platform]; driver != nil {
			reports, err := driver.Discover(ctx)
			if err != nil {
				failedPlatforms = append(failedPlatforms, platform)
				combined = errors.Join(combined, fmt.Errorf("discover %s: %w", platform, err))
				continue
			}
			for _, report := range reports {
				if len(s.AllowedHardware) > 0 && !s.AllowedHardware[report.HardwareHash] && !(report.IdentityUnconfirmed && s.AllowedHardware[report.ID]) {
					continue
				}
				report.Platform, report.NodeName = platform, s.NodeName
				if report.Readiness == "" {
					report.Readiness = "unverified"
				}
				devices = append(devices, report)
			}
		}
	}
	// Retain the best current transport for each verified physical device.
	sort.SliceStable(devices, func(i, j int) bool {
		a, b := devices[i], devices[j]
		priority := func(d protocol.Device) int {
			if d.Connection != "connected" {
				return 0
			}
			if d.Readiness == "ready" {
				return 2
			}
			return 1
		}
		if priority(a) != priority(b) {
			return priority(a) > priority(b)
		}
		return a.ConnectionID < b.ConnectionID
	})
	seen := map[string]bool{}
	unique := make([]protocol.Device, 0, 32)
	for _, device := range devices {
		if seen[device.ID] || device.ID == "" || device.ConnectionID == "" {
			continue
		}
		seen[device.ID] = true
		unique = append(unique, device)
		if len(unique) == 32 {
			break
		}
	}
	return unique, failedPlatforms, combined
}

type reportProgress struct {
	published int
	accepted  bool
}

type jobDone struct {
	journal Journal
	report  reportProgress
	err     error
}

func (s Service) runAssignment(ctx context.Context, j Journal, device protocol.Device, timing protocol.LeaseTiming, resume bool) (Journal, error) {
	progress := s.report
	if ctx.Err() != nil {
		return j, ctx.Err()
	}
	budget := timing.LeaseExpiresAt - timing.ServerTime
	if budget <= 0 || budget > 60_000 {
		return j, errors.New("cloud returned an invalid device lease")
	}
	leaseCtx, cancel := context.WithCancel(ctx)
	renewDone := make(chan struct{})
	lease := j.Assignment.Lease()
	go func() {
		defer close(renewDone)
		s.keepLease(leaseCtx, cancel, lease, time.Duration(budget)*time.Millisecond)
	}()
	defer func() { cancel(); <-renewDone }()
	var cursor int
	if progress != nil {
		cursor = progress.published
	}
	result, err := s.executeAssignment(leaseCtx, j, device, resume, &cursor)
	if progress != nil {
		progress.published = cursor
		if err == nil && result.Result != nil {
			// The journal is on disk. Deliver it directly while this phone's lease
			// is still renewing, even if another worker or the scheduler is busy.
			for attempt := 1; leaseCtx.Err() == nil; attempt++ {
				postErr := s.sendReport(leaseCtx, result, progress)
				if postErr == nil {
					break
				}
				if attempt >= 3 || !transientIOError(postErr) {
					log.Printf("defer report for %s: %v", j.Assignment.Job.RunID, postErr)
					break
				}
				if wait(leaseCtx, time.Second) != nil {
					break
				}
			}
		}
	}
	return result, err
}

func (s Service) executeAssignment(leaseCtx context.Context, j Journal, device protocol.Device, resume bool, published *int) (Journal, error) {
	job := j.Assignment.Job
	lease := j.Assignment.Lease()
	pause := func(cause string) (Journal, error) {
		err := s.pauseCheckpoint(&j, cause)
		return j, err
	}
	finish := func(result *protocol.Result) (Journal, error) {
		if result != nil {
			j.Result = result
			if j.Awake != nil && result.Verdict == "needs-review" && j.Awake.ReviewUntil == 0 {
				j.Awake.ReviewUntil = time.Now().Add(awakeReviewDuration).UnixMilli()
			}
			if err := s.Store.Save(&j); err != nil {
				return j, err
			}
		}
		return j, nil
	}
	if j.PendingStep != "" && !j.PendingTapProof {
		return finish(pendingReview(&j))
	}
	if job.AppID != s.AppIDs[job.Platform] || !hardwareHash.MatchString(device.HardwareHash) ||
		device.HardwareHash != j.Assignment.HardwareHash || device.Platform != job.Platform ||
		device.Connection != "connected" || (job.DeviceID != "" && job.DeviceID != device.HardwareHash) {
		return finish(&protocol.Result{Verdict: "blocked", Message: "The task does not match the approved app and verified device."})
	}
	if (job.VersionConfig != nil && (!s.supportsVersionBuild(job) || !j.Assignment.BuildPhaseManaged)) ||
		(job.APKID != "" && (job.Platform != protocol.Android || s.UploadedAPK == nil)) {
		return finish(&protocol.Result{Verdict: "blocked", Message: "This Runner cannot prepare the requested app build."})
	}
	driver := s.Drivers[device.Platform]
	if driver == nil {
		return finish(&protocol.Result{Verdict: "blocked", Message: "The device platform is unavailable."})
	}
	if job.Goal != nil {
		return s.runGoal(leaseCtx, j, device, driver)
	}
	windowMode := windowCheckMode(job)
	if windowMode != "" {
		probe, ok := driver.(interface{ ForWindowProbe(string) Driver })
		if !ok {
			return finish(&protocol.Result{Verdict: "blocked", Message: "当前 Runner 无法核实 iPhone 读窗使用的连接。"})
		}
		driver = probe.ForWindowProbe(windowMode)
	}
	if err := s.enableAwake(leaseCtx, &j, device, driver); err != nil {
		return j, err
	}
	if leaseCtx.Err() != nil {
		return j, nil
	}
	if job.APKID != "" {
		prepare := func(ctx context.Context) error {
			leaseTiming, err := s.Cloud.Renew(ctx, lease)
			if err != nil {
				return err
			}
			if timeLeft := leaseTiming.LeaseExpiresAt - leaseTiming.ServerTime; timeLeft <= 0 || timeLeft > 60_000 {
				return errors.New("cloud returned an invalid install lease")
			}
			j.InstallStarted = true
			return s.Store.Save(&j)
		}
		download := func(ctx context.Context, output io.Writer) error {
			return s.Cloud.DownloadAPK(ctx, lease, output)
		}
		canInstall := !resume && !j.InstallStarted && !job.BuildCheckOnly && j.Checkpoint == 0 && j.HandoffID == ""
		var checkpointErr error
		report := func(detail string) {
			if checkpointErr == nil {
				checkpointErr = s.recordBuildPreparation(leaseCtx, &j, detail)
			}
		}
		err := s.UploadedAPK.PrepareUploadedAPK(leaseCtx, device, job, canInstall, prepare, download, report)
		if checkpointErr != nil {
			return j, checkpointErr
		}
		if leaseCtx.Err() != nil || errors.Is(err, ErrDeviceDisconnected) {
			return j, nil
		}
		if err != nil {
			if result := installPreparationResult(err); result != nil {
				return finish(result)
			}
			if j.InstallStarted {
				if errors.Is(err, context.DeadlineExceeded) {
					return finish(&protocol.Result{Verdict: "needs-review", Message: "APK 安装等待超时，尚未核实结果。请查看手机上的安装提示和已装版本。"})
				}
				return finish(&protocol.Result{Verdict: "needs-review", Message: "已请求安装 APK，暂未核实结果。请在手机上核对安装提示和已安装版本，再重试。"})
			}
			return finish(&protocol.Result{Verdict: "blocked", Message: "未能核验或准备这台手机上的测试 APK。"})
		}
		if err := s.recordBuildPreparation(leaseCtx, &j, "已核对安卓手机上安装的 APK SHA-256。"); err != nil {
			return j, err
		}
	}
	if job.VersionConfig != nil {
		canLaunch := !j.BuildExecutionStarted
		isTestFlight := SupportsTestFlightBuild(job)
		err := s.prepareVersionBuild(leaseCtx, &j, device)
		if probe, ok := driver.(DeviceProbe); err == nil && ok && isTestFlight && canLaunch && device.Readiness != "ready" {
			check, stop := context.WithTimeout(leaseCtx, 30*time.Second)
			err = probe.Probe(check, device)
			stop()
			if err == nil {
				// Preparation may take time, so recheck the exact installed build
				// before opening the AUT or asking the Cloud to begin execution.
				err = s.prepareVersionBuild(leaseCtx, &j, device)
			}
		}
		if err == nil {
			err = s.beginVersionBuildCase(leaseCtx, &j)
		}
		if errors.Is(err, ErrVersionBuildCheckpoint) {
			return j, err
		}
		if leaseCtx.Err() != nil || errors.Is(err, ErrVersionBuildLease) || errors.Is(err, ErrDeviceDisconnected) {
			return j, nil
		}
		if err != nil {
			if errors.Is(err, errDataClearUncertain) {
				return finish(&protocol.Result{Verdict: "needs-review", Message: errDataClearUncertain.Error()})
			}
			if result := installPreparationResult(err); result != nil {
				return finish(result)
			}
			if !isTestFlight && j.InstallStarted && !j.BuildExecutionStarted {
				return finish(&protocol.Result{Verdict: "needs-review", Message: shortText(err.Error(), 400)})
			}
			return finish(&protocol.Result{Verdict: "blocked", Message: shortText(err.Error(), 400)})
		}
		resume = !canLaunch
	}
	var nextPublish time.Time
	publish := func(ctx context.Context, events []protocol.Event) error {
		for _, event := range events[*published:] {
			if err := s.Cloud.Event(ctx, lease, event); err != nil {
				return err
			}
			*published = event.Sequence
		}
		return nil
	}
	executor := Executor{Store: s.Store, Screenshots: s.Screenshots, ScreenChanged: s.screenChanged,
		Handoff: func(ctx context.Context, step, mode string) (protocol.Handoff, int64, error) {
			if s.screenSnapshot != nil {
				screen := s.screenSnapshot()
				if mode != "observe" && lockedScreen(screen) {
					if err := s.pauseCheckpoint(&j, "locked"); err != nil {
						return protocol.Handoff{}, 0, err
					}
				} else if j.PausedFor == "locked" && (mode == "observe" || screen != nil && screen.Lock == "unlocked") {
					// This handoff is still observing the same live session.
					j.PausedFor = ""
					if err := (Executor{Store: s.Store}).append(&j, "recovery", step, unlockedCheckpointMessage, false); err != nil {
						return protocol.Handoff{}, 0, err
					}
				}
			}
			if mode == "observe" && j.HandoffProof != nil {
				if verified, ok := s.Cloud.(interface {
					ObserveHandoff(context.Context, protocol.Lease, string, string, string, protocol.HandoffObservation) (protocol.Handoff, int64, error)
				}); ok {
					return verified.ObserveHandoff(ctx, lease, step, j.HandoffChallenge, j.HandoffPrevious, *j.HandoffProof)
				}
			}
			if j.HandoffChallenge != "" {
				client, ok := s.Cloud.(interface {
					ChallengeHandoff(context.Context, protocol.Lease, string, string, string) (protocol.Handoff, int64, error)
				})
				if !ok {
					return protocol.Handoff{}, 0, errors.New("当前后台连接不支持运行中发起人工协助")
				}
				// The server verifies the active step from its ordered receipts.
				if err := publish(ctx, j.Events); err != nil {
					return protocol.Handoff{}, 0, err
				}
				if j.HandoffPrevious != "" {
					linked, ok := s.Cloud.(interface {
						LinkedChallengeHandoff(context.Context, protocol.Lease, string, string, string, string) (protocol.Handoff, int64, error)
					})
					if !ok {
						return protocol.Handoff{}, 0, errors.New("当前后台连接不支持连续的人工提示")
					}
					return linked.LinkedChallengeHandoff(ctx, lease, step, mode, j.HandoffChallenge, j.HandoffPrevious)
				}
				return client.ChallengeHandoff(ctx, lease, step, mode, j.HandoffChallenge)
			}
			// The cloud needs the choice and earlier receipts before it can open
			// a human request on the selected path, even after a slow upload.
			if mode == "open" && hasBusinessBranch(j.Assignment.Job.Steps) {
				if err := publish(ctx, j.Events); err != nil {
					return protocol.Handoff{}, 0, err
				}
			}
			return s.Cloud.Handoff(ctx, lease, step, mode)
		},
		Publish: func(events []protocol.Event) {
			if leaseCtx.Err() != nil || time.Now().Before(nextPublish) {
				return
			}
			post, cancel := context.WithTimeout(leaseCtx, 750*time.Millisecond)
			defer cancel()
			if err := publish(post, events); err != nil {
				nextPublish = time.Now().Add(3 * time.Second)
			}
		},
	}
	if model, ok := s.Cloud.(interface {
		Vision(context.Context, protocol.Lease, protocol.VisionRequest) (protocol.VisionAssessment, error)
	}); ok && s.Vision {
		executor.Vision = func(ctx context.Context, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
			return model.Vision(ctx, lease, request)
		}
	}
	if assess, ok := s.Cloud.(interface {
		PermissionVision(context.Context, protocol.Lease, protocol.PermissionVisionRequest) (string, error)
	}); ok && s.Vision {
		executor.PermissionVision = func(ctx context.Context, req protocol.PermissionVisionRequest) (string, error) {
			// The cloud checks ordered step receipts before reading the frame.
			if err := publish(ctx, j.Events); err != nil {
				return "", err
			}
			return assess.PermissionVision(ctx, lease, req)
		}
	}
	if assess, ok := s.Cloud.(interface {
		HandoffVision(context.Context, protocol.Lease, protocol.HandoffVisionRequest) (protocol.VisionAssessment, error)
	}); ok && s.Vision {
		executor.HandoffVision = func(ctx context.Context, req protocol.HandoffVisionRequest) (protocol.VisionAssessment, error) {
			return assess.HandoffVision(ctx, lease, req)
		}
	}
	currentStep := func() string {
		if j.Checkpoint < len(job.Steps) {
			return job.Steps[j.Checkpoint].ID
		}
		return ""
	}
	retriedSetup := false
	for attempt := 0; attempt < 2; attempt++ {
		stepID := currentStep()
		var session Session
		var err error
		openStage := "open"
		reopener, canReopen := driver.(SessionReopener)
		if resume && j.SessionID != "" && canReopen {
			openStage = "reopen"
		}
		open := func(ctx context.Context) (Session, error) {
			if openStage == "reopen" {
				return reopener.Reopen(ctx, device, job.AppID, j.SessionID)
			}
			session, err := driver.Open(ctx, device, job.AppID, j.InitialWindowLaunch || (!resume && windowMode == "" && j.PausedFor != "window"))
			if err == nil && j.InitialWindowLaunch {
				j.InitialWindowLaunch = false
				if saveErr := s.Store.Save(&j); saveErr != nil {
					closeWindowSession(session)
					return nil, saveErr
				}
			}
			return session, err
		}
		if j.PausedFor == "window" {
			executor.Publish(j.Events)
			if result := expiredWindowRecovery(&j); result != nil {
				return finish(result)
			}
			var stop context.CancelFunc
			session, stop, err = openRecoveredWindow(leaseCtx, j.WindowRecoveryUntil, job.AppID, open, func(cause error) {
				_ = executor.failureWarning(&j, stepID, "reopen", cause, "")
			})
			if err == nil {
				defer stop() // WDA's process context remains valid through cleanup.
				if j.Checkpoint == 0 {
					if startErr := executor.start(&j); startErr != nil {
						closeWindowSession(session)
						return j, startErr
					}
				}
				j.PausedFor = ""
				if saveErr := executor.append(&j, "recovery", stepID, windowRestoredMessage, false); saveErr != nil {
					closeWindowSession(session)
					return j, saveErr
				}
			} else if leaseCtx.Err() == nil {
				if wdaRecoveryReason(err) != "" {
					_ = executor.failureWarning(&j, stepID, openStage, err, "")
				}
				if result := expiredWindowRecovery(&j); result != nil {
					return finish(result)
				}
				if errors.Is(err, ErrSessionLost) || errors.Is(err, ErrDeviceDisconnected) || transientIOError(err) {
					// Refresh inventory and the grant before the next route attempt.
					_ = wait(leaseCtx, time.Second)
					return j, nil
				}
			}
		} else {
			session, err = open(leaseCtx)
		}
		if err != nil {
			if leaseCtx.Err() != nil {
				return j, nil
			}
			if job.Platform == protocol.IOS && wdaRecoveryReason(err) != "" {
				startWindowRecovery(&j)
				j.InitialWindowLaunch = !resume && windowMode == "" && j.Checkpoint == 0 && j.PendingStep == ""
				j.PausedFor = "window"
				if saveErr := s.Store.Save(&j); saveErr != nil {
					return j, saveErr
				}
				_ = executor.failureWarning(&j, stepID, openStage, err, "")
				return j, nil
			}
			if !errors.Is(err, ErrDeviceDisconnected) {
				_ = executor.failureWarning(&j, stepID, openStage, err, "")
			}
			if result := expiredUnreachableHandoff(&j); result != nil {
				return finish(result)
			}
			if errors.Is(err, ErrDeviceDisconnected) {
				return pause("disconnected")
			}
			if readOnlyCheckpoint(&j) && (errors.Is(err, ErrUnlockRequired) || s.currentScreenLocked(leaseCtx, driver, device)) {
				return pause("locked")
			}
			if j.HandoffUntil > time.Now().UnixMilli() {
				return j, nil
			}
			if j.PendingStep != "" {
				return finish(pendingReview(&j))
			}
			log.Printf("Open automation session for %s: %v", job.Platform, err)
			return finish(&protocol.Result{Verdict: "blocked", StepID: stepID, Message: shortText(strings.Join(strings.Fields(err.Error()), " "), 360)})
		}
		if err := recordInstalledVersion(leaseCtx, session, executor, &j); err != nil {
			_ = session.Close(leaseCtx)
			return j, err
		}
		if identified, ok := session.(IdentifiedSession); ok {
			j.SessionID = identified.SessionID()
			if err := s.Store.Save(&j); err != nil {
				return j, err
			}
		}
		var result *protocol.Result
		var setupMessage string
		if setup, ok := session.(interface {
			PrepareCase(context.Context, protocol.Job, bool) error
		}); ok {
			err = setup.PrepareCase(leaseCtx, job, s.Vision)
		}
		// Only a proved read checkpoint may retry a transient helper ownership
		// error on resume. A foreign session or an unknown write stays fenced.
		setupError := err
		setupFailed := err != nil
		retrySetup := resume && attempt == 0 && readOnlyCheckpoint(&j) && errors.Is(err, ErrSessionLost) && !errors.Is(err, ErrDeviceDisconnected)
		if err == nil {
			var note string
			if source, ok := session.(interface{ TakeHelperRecoveryNote() string }); ok {
				note = strings.TrimSpace(source.TakeHelperRecoveryNote())
			}
			if note == "" && retriedSetup {
				note = "辅助会话已就绪，继续核对原步骤。"
			}
			if note != "" && stepID != "" {
				err = executor.start(&j)
				if err == nil {
					err = executor.append(&j, "recovery", stepID, shortText(note, 360), false)
				}
			}
			if err == nil {
				result, err = executor.Execute(leaseCtx, session, &j)
			}
		} else if !retrySetup && j.HandoffUntil > time.Now().UnixMilli() {
			// Opening the helper can temporarily fail after a lost session.
			// Keep the same durable request while the operator still has time.
			if leaseCtx.Err() == nil && !errors.Is(err, ErrDeviceDisconnected) {
				_ = executor.failureWarning(&j, stepID, "prepare", err, "")
			}
			err = errors.Join(ErrSessionLost, err)
		} else if !retrySetup && leaseCtx.Err() == nil && !errors.Is(err, ErrDeviceDisconnected) {
			setupMessage = "自动化会话准备未完成：" + shortText(err.Error(), 360)
			if diagnostic, advice := classifyFailure(job.Platform, "prepare", err); diagnostic != nil && diagnostic.Code == "helper-occupied" {
				setupMessage = advice
			}
			result = &protocol.Result{Verdict: "blocked", StepID: stepID, Message: setupMessage}
			err = nil
		}
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 5*time.Second)
		closeErr := session.Close(cleanupCtx)
		cleanupCancel()
		if closeErr != nil && leaseCtx.Err() == nil {
			_ = executor.failureWarning(&j, currentStep(), "close", closeErr, "")
		}
		if closeErr == nil && j.SessionID != "" {
			j.SessionID = ""
			if saveErr := s.Store.Save(&j); saveErr != nil {
				return j, saveErr
			}
		}
		if setupFailed && leaseCtx.Err() != nil {
			return j, nil // Preserve the checkpoint for the next valid grant.
		}
		if leaseCtx.Err() == nil && (errors.Is(err, ErrDeviceDisconnected) || errors.Is(err, ErrSessionLost)) {
			if result := expiredUnreachableHandoff(&j); result != nil {
				return finish(result)
			}
		}
		if errors.Is(err, ErrDeviceDisconnected) {
			return pause("disconnected")
		}
		if result != nil && (result.Verdict == "blocked" || result.Verdict == "failed" || result.Verdict == "inconclusive") && readOnlyCheckpoint(&j) &&
			leaseCtx.Err() == nil && s.currentScreenLocked(leaseCtx, driver, device) {
			return pause("locked")
		}
		if errors.Is(err, ErrSessionLost) && runningIOSCase(&j) {
			// Inventory can cancel this grant during session cleanup. Journal
			// the recovery locally; only a new valid grant can resume the case.
			startWindowRecovery(&j)
			if wdaRecoveryReason(err) != "" && leaseCtx.Err() != nil {
				_ = executor.failureWarning(&j, currentStep(), "execute", err, "")
			}
			return j, s.Store.Save(&j)
		}
		if errors.Is(err, ErrSessionLost) && closeErr == nil && leaseCtx.Err() == nil && attempt == 0 {
			if retrySetup {
				if warnErr := executor.failureWarning(&j, stepID, "prepare", setupError, "辅助会话暂时无法恢复，稍后在原步骤重试一次。"); warnErr != nil {
					return j, warnErr
				}
				if wait(leaseCtx, time.Second) != nil {
					return j, nil
				}
				retriedSetup = true
			}
			resume = true
			continue
		}
		if errors.Is(err, ErrSessionLost) {
			if j.HandoffUntil > time.Now().UnixMilli() {
				return j, nil
			}
			if j.PendingStep != "" {
				return finish(pendingReview(&j))
			}
			return finish(&protocol.Result{Verdict: "blocked", StepID: currentStep(), Message: "自动化会话未能在原步骤恢复。"})
		}
		if err != nil {
			return j, err
		}
		if setupMessage != "" {
			if warnErr := executor.failureWarning(&j, stepID, "prepare", setupError, "自动化会话准备未完成。"); warnErr != nil {
				return j, warnErr
			}
		}
		if closeErr != nil && result != nil && result.Verdict == "passed" {
			result = &protocol.Result{Verdict: "needs-review", Message: "The automation session could not be closed safely."}
		}
		return finish(result)
	}
	return j, nil
}

func (s Service) keepLease(ctx context.Context, cancel context.CancelFunc, lease protocol.Lease, initial time.Duration) {
	deadline := time.Now().Add(initial)
	cadence := min(5*time.Second, initial/2)
	for ctx.Err() == nil {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			cancel()
			return
		}
		if wait(ctx, min(cadence, remaining)) != nil {
			return
		}
		if time.Now().After(deadline) {
			cancel()
			return
		}
		requestCtx, stop := context.WithDeadline(ctx, deadline)
		start := time.Now()
		timing, err := s.Cloud.Renew(requestCtx, lease)
		stop()
		var status *cloud.StatusError
		if errors.As(err, &status) && status.Status == 409 {
			cancel()
			return
		}
		if err == nil {
			duration := timing.LeaseExpiresAt - timing.ServerTime
			if duration > 0 && duration <= 60_000 {
				deadline = start.Add(time.Duration(duration) * time.Millisecond)
				cadence = min(5*time.Second, time.Duration(duration)*time.Millisecond/2)
			}
		}
	}
}

func (s Service) Run(ctx context.Context) error {
	journals, err := s.Store.Load()
	if err != nil {
		return err
	}
	active := make(map[string]Journal)
	// Acknowledged journals may be removed before the next goal starts.
	// Keep the startup snapshot available for validating a leftover draft.
	for _, journal := range journals {
		if journal.Goal != nil && journal.Result != nil {
			s.goalHistory = append(s.goalHistory, journal)
		}
	}
	s.awakeStatus = &sync.Map{}
	for _, journal := range journals {
		if err := s.Store.retireClaim(journal.Assignment); err != nil {
			return err
		}
		active[journal.Assignment.Job.RunID] = journal
		s.Store.Menu.journal(&journal)
		if journal.Awake != nil {
			s.publishAwake(journal.Assignment.HardwareHash, "unavailable")
		}
	}
	published := make(map[string]int)
	reportedResults := make(map[string]bool)
	prepared, err := s.Store.loadPreparations()
	if err != nil {
		return err
	}
	if restorer, ok := s.Drivers[protocol.Android].(interface{ RestoreWirelessRoute(string, string) }); ok {
		for hash, receipt := range prepared {
			restorer.RestoreWirelessRoute(hash, receipt.ConnectionID)
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	defer func() {
		cancel()
		workers.Wait()
	}()
	watches := make(map[string]*screenWatch)
	previousDevices := make(map[string]recentDevice)
	completed := make(chan jobDone)
	recovering := make(chan struct{}, 2) // Bound concurrent reconnect traffic across the node.
	recoveryAvailable := make(chan struct{}, 1)
	running := make(map[string]bool)     // Only the scheduling goroutine changes device ownership.
	runningRuns := make(map[string]bool) // An expired, untouched offer can be reassigned to a different phone.
	start := func(j Journal, timing protocol.LeaseTiming, device protocol.Device, resume bool) error {
		runID := j.Assignment.Job.RunID
		if runningRuns[runID] {
			return errRunInProgress
		}
		if resume {
			select {
			case recovering <- struct{}{}:
			default:
				return errRecoveryBusy
			}
		} else {
			if previous, exists := active[runID]; exists &&
				(previous.Assignment.ClaimRequestID == "" || j.Assignment.ClaimRequestID == "") {
				return errRunInProgress
			}
			if err := s.Store.Save(&j); err != nil {
				return err
			}
			if err := s.Store.retireClaim(j.Assignment); err != nil {
				return err
			}
			delete(active, runID) // A newer offer supersedes the inactive, unexecuted one.
		}
		worker := s
		if watch := watches[device.ID]; watch != nil {
			worker.screenSnapshot = watch.snapshot
			worker.screenChanged = watch.changed
		}
		runningRuns[runID] = true
		workers.Add(1)
		acquiredRecovery := resume
		worker.report = &reportProgress{published: published[j.Assignment.Job.RunID]}
		go func() {
			defer workers.Done()
			result := j
			granted := !resume
			var err error
			if result.Assignment.ClaimRequestID != "" {
				timing, granted, err = worker.acceptClaim(ctx, &result, device)
				// No device action has occurred, even if the offer was recovered after restart.
				resume = false
			} else if resume {
				timing, granted, err = worker.recoverAssignment(ctx, &result, device)
			}
			if acquiredRecovery {
				<-recovering
				select {
				case recoveryAvailable <- struct{}{}:
				default:
				}
			}
			if granted && err == nil {
				result, err = worker.runAssignment(ctx, result, device, timing, resume)
			} else if err == nil && result.Result == nil {
				// A refused route stays fenced until the next normal check.
				_ = wait(ctx, 3*time.Second)
			}
			select {
			case completed <- jobDone{journal: result, report: *worker.report, err: err}:
			case <-ctx.Done():
			}
		}()
		return nil
	}
	rechecks := map[string]bool{}
	var lastCheck string
	var lastHeldRun string
	var manualTurn bool
	var preparedRequests []protocol.Preparation
	var preparing *preparationWork
	preparationDone := make(chan devicePreparation, 1)
	preparationHint := make(chan string)
	var wirelessHold []string
	type wirelessController interface {
		SetReconnectPolicy(hold, requested []string)
	}
	androidWiFi, hasAndroidWiFi := s.Drivers[protocol.Android].(wirelessController)
	iosWiFi, hasiOSWiFi := s.Drivers[protocol.IOS].(wirelessController)
	var drainChanged <-chan struct{}
	if s.UpdateDrain != nil {
		drainChanged = s.UpdateDrain.changed
	}

	for ctx.Err() == nil {
		if preparing == nil && s.UpdateDrain.requested() && canDrain(running, active, reportedResults) {
			s.UpdateDrain.holdAtIdle(ctx)
			if ctx.Err() != nil {
				break
			}
		}
		devices, failedPlatforms, err := s.inventory(ctx)
		devices = slices.DeleteFunc(devices, func(d protocol.Device) bool {
			return d.DebugTransport == "wireless" && d.Connection == "connected" && slices.Contains(wirelessHold, d.HardwareHash)
		})
		observedAt := time.Now()
		s.watchScreens(ctx, watches, devices, running, keepScreenSubscriptions(previousDevices, failedPlatforms, observedAt, devices...)...)
		if err != nil {
			log.Print(err)
		}
		inventory := make(map[string]protocol.Device)
		occupied := occupiedHardware(active, running)
		testFlight := s.supportsTestFlight()
		checking := s.markNextCheck(devices, prepared, rechecks, occupied, lastCheck, preparing == nil && !manualTurn && !s.UpdateDrain.requested())
		if checking != "" {
			lastCheck = checking
		}
		for i := range devices {
			device := &devices[i]
			if preparing != nil && preparing.matches(*device) {
				device.Readiness, device.VerificationPhase, device.Detail = "unverified", "checking", preparing.detail
			}
			if status, ok := s.awakeStatus.Load(device.ID); ok && device.Screen != nil {
				device.Screen.KeepAwake = status.(string)
			}
			if ((s.Builds[protocol.Android] != nil && device.Platform == protocol.Android) || (testFlight && device.Platform == protocol.IOS)) &&
				device.Connection == "connected" && device.ID == device.HardwareHash && hardwareHash.MatchString(device.HardwareHash) {
				device.SupportsBuildInstall = true
			}
			inventory[device.ID] = *device
		}
		devices, menuDevices := reconcileInventory(devices, inventory, previousDevices, failedPlatforms, observedAt)
		invalidateOfflinePreparations(devices, prepared)
		if preparing != nil && !preparing.matches(inventory[preparing.device.ID]) {
			preparing.cancel()
		}
		heldRuns := heldRunsForHeartbeat(active, lastHeldRun)
		// Running phones stay in the heartbeat. Only idle workers' routes may
		// be used for preparation, restoring settings or a new assignment.
		for hardware := range running {
			delete(inventory, hardware)
		}
		hb, heartbeatErr := s.Cloud.Heartbeat(ctx, protocol.Heartbeat{NodeName: s.NodeName, Devices: devices, FailedPlatforms: failedPlatforms, HeldRuns: heldRuns, PreparedRequests: preparedRequests, SupportsWirelessReconnect: hasAndroidWiFi || hasiOSWiFi})
		s.Store.Menu.inventory(menuDevices, heartbeatErr, err)
		if heartbeatErr != nil {
			if preparing != nil {
				preparing.cancel()
			}
			if ctx.Err() != nil {
				break
			}
			for _, j := range active {
				if _, err := s.closeExpiredUnreachable(j, active); err != nil {
					return err
				}
			}
			log.Print(heartbeatErr)
		} else {
			var wifi protocol.WirelessReconnect
			if hb.WirelessReconnect != nil {
				wifi = *hb.WirelessReconnect
				// A raw ADB or Xcode route can already exist on another Mac.
				// Let the selected Runner use a shared wireless device for new work.
				for _, hash := range wifi.Hold {
					if d := inventory[hash]; d.DebugTransport == "wireless" {
						delete(inventory, hash)
						if checking == hash {
							checking = ""
						}
					}
				}
			}
			wirelessHold = wifi.Hold
			if hasAndroidWiFi {
				androidWiFi.SetReconnectPolicy(wifi.Hold, wifi.Android)
			}
			if hasiOSWiFi {
				iosWiFi.SetReconnectPolicy(wifi.Hold, wifi.IOS)
			}
			if preparing != nil {
				if !preparing.granted(hb) || !preparing.matches(inventory[preparing.device.ID]) {
					preparing.cancel()
				}
				delete(inventory, preparing.device.ID)
			}
			if len(heldRuns) > 0 {
				lastHeldRun = heldRuns[len(heldRuns)-1]
			}
			_, canAccept := s.Cloud.(claimAcceptor)
			s.claimReceipts = hb.SupportsClaimReceipts && canAccept
			preparedRequests = nil // The server processed the acknowledgment in this heartbeat.
			for _, id := range hb.RecheckHardwareHashes {
				rechecks[id] = true
			}
			if err := s.schedule(ctx, active, running, inventory, start, failedPlatforms...); err != nil {
				return err
			}
			// Claims and live result delivery do not wait for a backlog from
			// an earlier process. A saved cursor continues on the next heartbeat.
			if len(active) != 0 {
				catchup, stop := context.WithTimeout(ctx, 8*time.Second)
				err := s.reportFinished(catchup, active, published, reportedResults, hb.Acknowledged)
				stop()
				if err != nil && ctx.Err() == nil {
					log.Print(err)
				}
				if err := s.restoreFinishedAwake(ctx, active, inventory, hb.Acknowledged); err != nil && ctx.Err() == nil {
					return err
				}
			}
			if preparing == nil && !s.UpdateDrain.requested() {
				manualTurn = false
				work := s.nextPreparation(checking, hb, inventory, occupiedHardware(active, running))
				if work != nil {
					preparing = work
					manualTurn = work.request.RequestID == "" && len(hb.Preparations) > 0
					workCtx, stop := context.WithCancel(ctx)
					work.cancel, work.ctx = stop, workCtx
					s.Store.Menu.preparation(&work.device)
					workers.Add(1)
					go func(previous devicePreparation) {
						defer workers.Done()
						receipt := probePreparation(workCtx, work.device, work.probe, previous, work.request.RequestID != "", func(hint string) {
							select {
							case preparationHint <- hint:
							case <-workCtx.Done():
							}
						})
						preparationDone <- receipt
					}(prepared[work.device.ID])
				}
			}
		}
		if preparing == nil && s.UpdateDrain.requested() && canDrain(running, active, reportedResults) {
			continue
		}
		select {
		case hint := <-preparationHint:
			preparing.detail = hint
		case receipt := <-preparationDone:
			if preparing.ctx.Err() == nil {
				id := preparing.device.ID
				if err := s.Store.savePreparation(id, receipt); err != nil {
					return err
				}
				prepared[id] = receipt
				delete(rechecks, id)
				if preparing.request.RequestID != "" {
					preparedRequests = []protocol.Preparation{preparing.request}
				}
			}
			preparing.cancel()
			preparing = nil
			s.Store.Menu.preparation(nil)
		case out := <-completed:
			runID := out.journal.Assignment.Job.RunID
			delete(runningRuns, runID)
			published[runID] = out.report.published
			if out.report.accepted {
				reportedResults[runID] = true
			}
			delete(running, out.journal.Assignment.HardwareHash)
			if id := out.journal.Assignment.HardwareHash; prepared[id].ToolsVerified && failedToolCheck(out.journal) {
				receipt := prepared[id]
				receipt.ToolsVerified, receipt.checked = false, false
				if err := s.Store.savePreparation(id, receipt); err != nil {
					return err
				}
				prepared[id] = receipt
			}
			if errors.Is(out.err, errOfferGone) {
				if err := s.Store.Remove(runID); err != nil {
					return err
				}
				delete(published, runID)
				continue
			}
			if out.err != nil && !errors.Is(out.err, context.Canceled) {
				log.Printf("case %s stopped: %v", out.journal.Assignment.Job.RunID, out.err)
				if out.journal.Result == nil {
					out.journal.Result = &protocol.Result{Verdict: "needs-review", Message: "本次执行异常停止，请核对这台设备上最后一步的结果。"}
				}
				if err := s.Store.Save(&out.journal); err != nil {
					return errors.Join(out.err, err)
				}
			}
			if out.report.accepted && out.journal.Awake == nil && out.journal.Result.Verdict != "needs-review" {
				if err := s.Store.Remove(runID); err != nil {
					return err
				}
				delete(published, runID)
				delete(reportedResults, runID)
			} else {
				active[runID] = out.journal
			}
		case <-recoveryAvailable:
		case <-drainChanged:
		case <-ctx.Done():
		case <-time.After(3 * time.Second):
		}
	}
	return nil
}

// Try one granted probe. When both kinds are pending, reserve the next
// heartbeat for a manual request. The cloud retains it until acknowledged.
func (s Service) nextPreparation(checking string, hb protocol.HeartbeatReply, inventory map[string]protocol.Device, occupied map[string]bool) *preparationWork {
	queue := hb.Preparations
	if checking != "" && hb.RecheckDeviceID == checking {
		queue = append([]protocol.Preparation{{DeviceID: checking}}, queue...)
	}
	for _, request := range queue {
		device := inventory[request.DeviceID]
		probe, ok := s.Drivers[device.Platform].(DeviceProbe)
		if !ok || occupied[device.ID] || device.Connection != "connected" || device.ID != device.HardwareHash {
			continue
		}
		return &preparationWork{request: request, device: device, probe: probe}
	}
	return nil
}

// A declined check must yield its slot to the next physical device. Keep
// other unverified routes out of claims until their own check succeeds.
func (s Service) markNextCheck(devices []protocol.Device, prepared map[string]devicePreparation, rechecks, occupied map[string]bool, previous string, allow bool) string {
	start := 0
	for i := range devices {
		if devices[i].ID == previous {
			start = i + 1
			break
		}
	}
	selected := ""
	for i := range devices {
		device := &devices[(start+i)%len(devices)]
		required := ""
		if tools, ok := s.Drivers[device.Platform].(toolProbe); ok {
			required = tools.PreparationKey(*device)
		}
		if !reconcilePreparation(device, prepared[device.ID], rechecks[device.ID], !occupied[device.ID], required) {
			continue
		}
		if allow && selected == "" {
			selected = device.ID
		} else {
			device.VerificationPhase = ""
		}
	}
	return selected
}

// An unreachable phone cannot supply new evidence once its original human
// deadline has elapsed. Keep the saved checkpoint and settings for review.
func expiredUnreachableHandoff(j *Journal) *protocol.Result {
	if j.HandoffUntil == 0 || time.Now().UnixMilli() < j.HandoffUntil || j.Checkpoint >= len(j.Assignment.Job.Steps) {
		return nil
	}
	// Give an already recorded observation the same bounded recovery opportunity as a
	// read checkpoint. The server alone grants ownership using a fresh observation.
	if j.HandoffProof != nil && time.Now().Before(time.UnixMilli(j.HandoffUntil).Add(5*time.Minute)) {
		return nil
	}
	step := j.Assignment.Job.Steps[j.Checkpoint]
	if j.HandoffProof != nil {
		return &protocol.Result{Verdict: "needs-review", StepID: step.ID, Message: "Runner 已在期限内核实人工操作，但未能在租约有效时将完成回执同步到后台。"}
	}
	if step.Action != "handoff" && j.HandoffChallenge == "" {
		return nil
	}
	return &protocol.Result{Verdict: "needs-review", StepID: step.ID, Message: "人工等待已到期，与设备、自动化会话或后台的连接未恢复，无法核实该步骤。"}
}

func (s Service) closeExpiredUnreachable(j Journal, active map[string]Journal) (bool, error) {
	if j.Result != nil {
		return false, nil
	}
	j.Result = expiredWindowRecovery(&j)
	if j.Result == nil {
		j.Result = expiredUnreachableHandoff(&j)
	}
	if j.Result == nil {
		j.Result = expiredInstallConfirmation(&j)
	}
	if j.Result == nil {
		return false, nil
	}
	if err := s.Store.Save(&j); err != nil {
		return false, err
	}
	active[j.Assignment.Job.RunID] = j
	return true, nil
}

// These receipts are durable and no worker is touching the phone. A new
// Runner can recover them under the original run and hardware identity.
func canDrain(running map[string]bool, active map[string]Journal, reported map[string]bool) bool {
	if len(running) != 0 {
		return false
	}
	for id, j := range active {
		if j.Assignment.ClaimRequestID != "" {
			// The offer is durable and cannot operate the phone. A new process
			// can reconcile it even if the phone is offline during this update.
			continue
		}
		if j.Result != nil && (reported[id] || j.CheckpointSettled) {
			continue
		}
		if j.PausedFor != "" && safeCheckpointResume(&j) {
			continue
		}
		return false
	}
	return true
}

func occupiedHardware(active map[string]Journal, running map[string]bool) map[string]bool {
	occupied := make(map[string]bool, len(active)+len(running))
	maps.Copy(occupied, running)
	for _, j := range active {
		occupied[j.Assignment.HardwareHash] = true
	}
	return occupied
}

var errRecoveryBusy = errors.New("checkpoint recovery slots in use")
var errRunInProgress = errors.New("the run journal is owned by another worker")

func (s *Service) schedule(ctx context.Context, active map[string]Journal, running map[string]bool, inventory map[string]protocol.Device,
	start func(Journal, protocol.LeaseTiming, protocol.Device, bool) error, failedPlatforms ...string) error {
	occupied := occupiedHardware(active, running)
	// Bound a burst of slow claims at admission. An RPC already sent can
	// still return its assignment, which must be journaled before yielding.
	claimUntil := time.Now().Add(2 * time.Second)
	for ctx.Err() == nil && time.Now().Before(claimUntil) && !s.UpdateDrain.requested() {
		pick, timing, device := s.claim(ctx, inventory, occupied)
		if pick == nil {
			break
		}
		if err := start(*pick, timing, device, false); err != nil {
			if errors.Is(err, errRunInProgress) {
				occupied[device.ID] = true // Retry its saved claim key later; admit the other phones now.
				continue
			}
			return err
		}
		running[device.ID], occupied[device.ID] = true, true
	}
	for _, runID := range orderedAfter(active, s.lastResumeRun) {
		if ctx.Err() != nil {
			break
		}
		j := active[runID]
		if j.Result != nil || running[j.Assignment.HardwareHash] || (s.UpdateDrain.requested() &&
			(j.Assignment.ClaimRequestID != "" || j.PausedFor != "" && safeCheckpointResume(&j))) {
			continue
		}
		device, ok := inventory[j.Assignment.DeviceID]
		if !ok || device.Connection != "connected" || device.IdentityUnconfirmed {
			if j.Assignment.ClaimRequestID != "" {
				continue
			}
			if !device.IdentityUnconfirmed && !slices.Contains(failedPlatforms, j.Assignment.Job.Platform) {
				if err := s.pauseCheckpoint(&j, "disconnected"); err != nil {
					log.Print(err)
					continue
				}
				active[j.Assignment.Job.RunID] = j
			}
			if _, err := s.closeExpiredUnreachable(j, active); err != nil {
				log.Print(err)
			}
			continue
		}
		if device.ID != j.Assignment.HardwareHash || device.HardwareHash != j.Assignment.HardwareHash || device.Platform != j.Assignment.Job.Platform || device.ConnectionID == "" {
			continue
		}
		if j.Assignment.ClaimRequestID != "" && lockedScreen(device.Screen) {
			continue
		}
		if readOnlyCheckpoint(&j) && lockedScreen(device.Screen) {
			if err := s.pauseCheckpoint(&j, "locked"); err != nil {
				log.Print(err)
			}
			active[j.Assignment.Job.RunID] = j
			if _, err := s.closeExpiredUnreachable(j, active); err != nil {
				log.Print(err)
			}
			continue
		}
		// An admitted device worker owns reconnect, receipt replay and the
		// saved step. Recovery of one phone cannot block this Mac's heartbeat.
		if err := start(j, protocol.LeaseTiming{}, device, true); err != nil {
			if errors.Is(err, errRecoveryBusy) {
				continue
			}
			return err
		}
		s.lastResumeRun = runID
		running[device.ID] = true
		delete(active, runID)
	}
	return nil
}

// Acquire the current route before touching the phone. A lost grant response
// leaves the same replayable checkpoint on disk.
func (s Service) recoverAssignment(ctx context.Context, j *Journal, device protocol.Device) (protocol.LeaseTiming, bool, error) {
	timing, err := s.reconnectCheckpoint(ctx, j, device)
	if err == nil {
		j.Assignment.ConnectionID = timing.ConnectionID
		j.Assignment.LeaseExpiresAt = timing.LeaseExpiresAt
		return timing, true, s.Store.Save(j)
	}
	j.Result = expiredWindowRecovery(j)
	if j.Result == nil {
		j.Result = expiredUnreachableHandoff(j)
	}
	if j.Result == nil {
		j.Result = expiredInstallConfirmation(j)
	}
	now := time.Now().UnixMilli()
	if j.Result == nil && hasStatus(err, 409) && j.Assignment.LeaseExpiresAt <= now && j.HandoffUntil <= now {
		j.Result = &protocol.Result{Verdict: "needs-review", Message: "The cloud lease expired before Runner could resume the saved checkpoint."}
		if j.HandoffProof != nil {
			j.Result.Message = "Runner 已在期限内核实人工操作，后台未能重新授权原任务继续。"
		}
		if j.Assignment.BuildPhaseManaged && requiresInstallConfirmation(j.Assignment.Job) && !j.BuildPreparationVerified {
			j.Result = &protocol.Result{Verdict: "blocked", Message: "执行器未能在租约过期前重新连接测试手机，尚未开始测试用例。"}
		}
	}
	if j.Result != nil {
		return timing, false, s.Store.Save(j)
	}
	return timing, false, nil
}

type claimAcceptor interface {
	AcceptClaim(context.Context, protocol.Lease, string, string) (protocol.ResumeGrant, error)
}

var errOfferGone = errors.New("unstarted claim offer was released")

func (s Service) acceptClaim(ctx context.Context, j *Journal, device protocol.Device) (protocol.LeaseTiming, bool, error) {
	client, ok := s.Cloud.(claimAcceptor)
	if !ok || device.Connection != "connected" || device.ID != j.Assignment.HardwareHash ||
		device.HardwareHash != device.ID || device.Platform != j.Assignment.Job.Platform || device.ConnectionID == "" ||
		(device.Readiness != "ready" && !(j.Assignment.BuildPhaseManaged && device.SupportsBuildInstall)) {
		return protocol.LeaseTiming{}, false, nil
	}
	grant, err := client.AcceptClaim(ctx, j.Assignment.Lease(), j.Assignment.HardwareHash, device.ConnectionID)
	if hasStatus(err, 409) {
		return protocol.LeaseTiming{}, false, errOfferGone
	}
	if err != nil {
		if ctx.Err() == nil {
			log.Print(err)
		}
		return protocol.LeaseTiming{}, false, nil
	}
	if grant.ConnectionID != device.ConnectionID || !leaseToken.MatchString(grant.LeaseToken) ||
		grant.LeaseToken == j.Assignment.LeaseToken || grant.LeaseExpiresAt <= grant.ServerTime ||
		grant.LeaseExpiresAt-grant.ServerTime > 60_000 {
		return protocol.LeaseTiming{}, false, nil
	}
	accepted := *j
	accepted.Assignment.ClaimRequestID = ""
	accepted.Assignment.LeaseToken = grant.LeaseToken
	accepted.Assignment.LeaseExpiresAt = grant.LeaseExpiresAt
	accepted.Assignment.ConnectionID = grant.ConnectionID
	if err := s.Store.Save(&accepted); err != nil {
		log.Print(err)
		return protocol.LeaseTiming{}, false, nil
	}
	*j = accepted
	return grant.LeaseTiming, true, nil
}

func (s Service) claim(ctx context.Context, inventory map[string]protocol.Device, occupied map[string]bool) (*Journal, protocol.LeaseTiming, protocol.Device) {
	claim := protocol.Claim{SupportsGoals: s.SupportsGoals && s.claimReceipts, HardwareHashes: []string{}, SupportsHandoff: true, SupportsExternalCompletion: true,
		SupportsPermissionChoice: true, SupportsManualVerification: true, BuildScope: "installed", SupportsTestFlight: s.supportsTestFlight()}
	if s.UploadedAPK != nil {
		claim.BuildScope = "uploaded-apk"
	}
	if s.Builds[protocol.Android] != nil {
		claim.BuildScope, claim.SupportsBuildPhase = androidOSSPhoneBuildScope, true
		if s.UploadedAPK != nil {
			claim.BuildScope = androidOSSBuildScope
			_, claim.SupportsClearData = s.Builds[protocol.Android].(versionDataClearer)
		}
	}
	for id, device := range inventory {
		if device.Connection != "connected" || id != device.HardwareHash || !hardwareHash.MatchString(id) || occupied[id] {
			continue
		}
		if lockedScreen(device.Screen) {
			continue
		}
		if device.Readiness == "ready" {
			claim.HardwareHashes = append(claim.HardwareHashes, id)
		}
		if device.SupportsBuildInstall && ((claim.SupportsBuildPhase && device.Platform == protocol.Android) ||
			(claim.SupportsTestFlight && device.Platform == protocol.IOS)) {
			claim.BuildHardwareHashes = append(claim.BuildHardwareHashes, id)
		}
	}
	sort.Strings(claim.HardwareHashes)
	sort.Strings(claim.BuildHardwareHashes)
	// This check admits one claim. If a drain arrives during this RPC, Run
	// must accept and finish its assignment before it can acknowledge idle.
	if (len(claim.HardwareHashes) == 0 && len(claim.BuildHardwareHashes) == 0) || s.UpdateDrain.requested() {
		return nil, protocol.LeaseTiming{}, protocol.Device{}
	}
	if s.claimReceipts {
		keys, err := s.Store.claimRequests(claim.HardwareHashes, claim.BuildHardwareHashes)
		if err != nil {
			log.Print(err)
			return nil, protocol.LeaseTiming{}, protocol.Device{}
		}
		claim.ClaimRequests = keys
	}
	response, err := s.Cloud.Claim(ctx, claim)
	var status *cloud.StatusError
	if errors.As(err, &status) && status.Status == 400 {
		log.Print("the Harness server must support scoped Go Runner claims")
	} else if err != nil && ctx.Err() == nil {
		log.Print(err)
	}
	if err != nil || response.Assignment == nil {
		return nil, protocol.LeaseTiming{}, protocol.Device{}
	}
	a := *response.Assignment
	device := inventory[a.DeviceID]
	if a.Job.Goal != nil && !claim.SupportsGoals {
		return nil, protocol.LeaseTiming{}, protocol.Device{}
	}
	if (s.claimReceipts && (a.ClaimRequestID == "" || a.ClaimRequestID != claim.ClaimRequests[a.HardwareHash])) || a.DeviceID != a.HardwareHash || device.Platform != a.Job.Platform || device.ConnectionID != a.ConnectionID ||
		(!slices.Contains(claim.HardwareHashes, a.DeviceID) && !slices.Contains(claim.BuildHardwareHashes, a.DeviceID)) {
		log.Print("cloud returned an assignment outside the advertised device routes")
		return nil, protocol.LeaseTiming{}, protocol.Device{}
	}
	return &Journal{Assignment: a}, protocol.LeaseTiming{LeaseExpiresAt: a.LeaseExpiresAt, ServerTime: response.ServerTime}, device
}

// Start after the last attempt even when that run was removed. This keeps a
// slow or denied phone from consuming every round of shared maintenance.
func orderedAfter(active map[string]Journal, previous string) []string {
	ids := slices.Sorted(maps.Keys(active))
	start, found := slices.BinarySearch(ids, previous)
	if found {
		start++
	}
	return append(ids[start:], ids[:start]...)
}

// Closed reviews can outnumber connected phones. Rotate through the API's
// 32 acknowledgments per heartbeat so a backlog cannot reject the inventory.
func heldRunsForHeartbeat(active map[string]Journal, previous string) []string {
	var held []string
	for _, id := range orderedAfter(active, previous) {
		j := active[id]
		if j.ResumeID == "" && (j.Result == nil || j.Result.Verdict != "needs-review") {
			continue
		}
		held = append(held, id)
		if len(held) == 32 {
			break
		}
	}
	return held
}

func (s *Service) reportFinished(ctx context.Context, active map[string]Journal, published map[string]int, reported map[string]bool, acknowledgments []string) error {
	acknowledged := make(map[string]bool, len(acknowledgments))
	for _, runID := range acknowledgments {
		acknowledged[runID] = true
	}
	var combined error
	for _, runID := range orderedAfter(active, s.lastReportRun) {
		if ctx.Err() != nil {
			break
		}
		j := active[runID]
		s.lastReportRun = runID
		progress := reportProgress{published: published[runID], accepted: reported[runID] || j.CheckpointSettled}
		err := s.sendReport(ctx, j, &progress)
		// A stale credential cannot post a result. The original resume receipt can
		// confirm closure, including when a review was settled with the phone offline.
		conflict := hasStatus(err, 409)
		if j.ResumeID != "" && !progress.accepted &&
			((j.Result != nil && conflict) || (acknowledged[runID] && (err == nil || conflict))) {
			if settled, checkErr := s.settleLostCheckpoint(ctx, &j); settled || checkErr != nil {
				progress.accepted, err = settled, checkErr
			}
		}
		if j.CheckpointSettled {
			active[runID] = j
		}
		published[runID] = progress.published
		if progress.accepted {
			reported[runID] = true
		}
		if err != nil || j.Result == nil || !progress.accepted {
			if j.Result != nil {
				combined = errors.Join(combined, err)
			}
			continue
		}
		if j.Awake != nil || (j.Result.Verdict == "needs-review" && !acknowledged[runID] && !j.CheckpointSettled) {
			continue
		}
		if err := s.Store.Remove(runID); err != nil {
			return err
		}
		delete(active, runID)
		delete(published, runID)
		delete(reported, runID)
	}
	return combined
}

// Retry with the original event sequences and lease token after an uncertain
// response. Accepted receipts need only local cleanup.
func (s Service) sendReport(ctx context.Context, j Journal, progress *reportProgress) error {
	if progress.accepted {
		return nil
	}
	lease := j.Assignment.Lease()
	for _, event := range reportableEvents(j, progress.published) {
		if err := s.Cloud.Event(ctx, lease, event); err != nil {
			return err
		}
		progress.published = event.Sequence
	}
	if j.Result != nil {
		if j.Assignment.Job.Goal != nil {
			client, ok := s.Cloud.(goalCloud)
			if !ok {
				return errors.New("missing goal transport")
			}
			if err := client.FinishGoal(ctx, lease, j.Result.Verdict == "needs-review"); err != nil {
				return err
			}
			progress.accepted = true
			return nil
		}
		if err := s.Cloud.Result(ctx, lease, *j.Result); err != nil {
			return err
		}
		progress.accepted = true
	}
	return nil
}
