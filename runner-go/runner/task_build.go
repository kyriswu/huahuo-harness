package runner

import (
	"context"
	"errors"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const (
	androidOSSBuildScope      = "android-oss"
	androidOSSPhoneBuildScope = "android-oss-phone"
)

var (
	ErrInstallCancelled           = errors.New("手机已取消安装，本次用例未开始。需要继续测试时，请重新发起任务。")
	ErrInstallConfirmationTimeout = errors.New("等待手机确认安装超时")
	ErrVersionBuildUnsupported    = errors.New("当前 Go Runner 不支持该任务的版本准备方式")
	ErrVersionBuildLease          = errors.New("未能确认版本准备租约，正在等待重新连接")
	ErrVersionBuildCheckpoint     = errors.New("未能持久化版本准备检查点")
)

type VersionBuildPreparer interface {
	PrepareVersionBuild(context.Context, protocol.Device, protocol.Job, bool, time.Time,
		func(context.Context, time.Time) error, func(string)) error
}

type versionDataClearer interface {
	ClearVerifiedData(context.Context, protocol.Device, protocol.Job, func(context.Context) error) error
}

var errDataClearUncertain = errors.New("清除应用数据的结果待核对，已保留检查点。")

func requiresDataClear(job protocol.Job) bool {
	build := job.VersionConfig
	return build != nil && job.Platform == protocol.Android && build.InstallMode == "android_oss" && build.Delivery == "runner" && build.ClearData && !job.BuildCheckOnly
}

type versionBuildCloud interface {
	BeginCase(context.Context, protocol.Lease) (protocol.LeaseTiming, error)
}

func SupportsVersionBuild(job protocol.Job) bool {
	build := job.VersionConfig
	return job.Platform == protocol.Android && job.APKID == "" && build != nil &&
		build.InstallMode == "android_oss" && (build.Delivery == "runner" || (build.Delivery == "phone" && !build.ClearData))
}

func SupportsTestFlightBuild(job protocol.Job) bool {
	build := job.VersionConfig
	return job.Platform == protocol.IOS && job.APKID == "" && build != nil &&
		build.InstallMode == "ios_testflight" && build.TestFlightURL != "" &&
		build.ExpectedVersion != "" && build.ExpectedBuild != "" &&
		build.OSSURL == "" && build.FileHash == "" && build.Delivery == "" && !build.ClearData &&
		(build.InstallTimeoutMs == 0 || build.InstallTimeoutMs >= 10_000 && build.InstallTimeoutMs <= 600_000)
}

func supportsManagedBuild(job protocol.Job) bool {
	return SupportsVersionBuild(job) || SupportsTestFlightBuild(job)
}

func requiresInstallConfirmation(job protocol.Job) bool {
	return SupportsTestFlightBuild(job) || (SupportsVersionBuild(job) && job.VersionConfig.Delivery == "phone")
}

func (s Service) supportsTestFlight() bool {
	return s.Builds[protocol.IOS] != nil && s.Drivers[protocol.IOS] != nil && s.AppIDs[protocol.IOS] != ""
}

func (s Service) supportsVersionBuild(job protocol.Job) bool {
	if job.Platform == protocol.IOS {
		return s.supportsTestFlight() && SupportsTestFlightBuild(job)
	}
	if job.VersionConfig != nil && job.VersionConfig.ClearData {
		if _, ok := s.Builds[protocol.Android].(versionDataClearer); !ok {
			return false
		}
	}
	return s.Builds[protocol.Android] != nil && SupportsVersionBuild(job)
}

func validBuildLease(timing protocol.LeaseTiming) bool {
	return timing.ServerTime > 0 && timing.LeaseExpiresAt > timing.ServerTime &&
		timing.LeaseExpiresAt-timing.ServerTime <= 60_000
}

func (s Service) recordBuildPreparation(ctx context.Context, j *Journal, detail string) error {
	if j.BuildExecutionStarted || ctx.Err() != nil {
		return nil
	}
	detail = strings.TrimSpace(detail)
	if detail == "" || len(detail) > 2_000 {
		return nil
	}
	if n := len(j.Events); n != 0 && j.Events[n-1].Kind == "preparation" && j.Events[n-1].Message == detail {
		return nil
	}
	event := protocol.Event{Sequence: len(j.Events) + 1, Kind: "preparation", Message: detail}
	switch detail {
	case protocol.InstallAndroidDownload:
		event.InstallPrompt = "android-download"
	case protocol.InstallAndroidConfirm:
		event.InstallPrompt = "android-confirmation"
	case protocol.InstallTestFlight:
		event.InstallPrompt = "testflight"
	}
	next := *j
	next.Events = append(next.Events, event)
	if err := s.Store.Save(&next); err != nil {
		return errors.Join(ErrVersionBuildCheckpoint, err)
	}
	*j = next
	// Send a live update. The durable journal will resend it with the report.
	postCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_ = s.Cloud.Event(postCtx, j.Assignment.Lease(), event)
	return nil
}

func installPreparationResult(err error) *protocol.Result {
	issue := ""
	switch {
	case errors.Is(err, ErrInstallCancelled):
		issue = "install-cancelled"
	case errors.Is(err, ErrInstallConfirmationTimeout):
		issue = "install-confirmation-timeout"
	default:
		return nil
	}
	return &protocol.Result{Verdict: "blocked", Message: shortText(err.Error(), 400), PreparationIssue: issue}
}

func expiredInstallConfirmation(j *Journal) *protocol.Result {
	if j.BuildInstallDeadline == 0 || j.BuildPreparationVerified || j.BuildExecutionStarted ||
		time.Now().UnixMilli() < j.BuildInstallDeadline {
		return nil
	}
	return &protocol.Result{
		Verdict: "blocked", PreparationIssue: "install-confirmation-timeout",
		Message: "安装等待已到期，未能重新连接手机核对版本。本次用例未开始。请确认安装结果后重新发起测试。",
	}
}

func (s Service) prepareVersionBuild(ctx context.Context, j *Journal, device protocol.Device) error {
	a := j.Assignment
	job := a.Job
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !s.supportsVersionBuild(job) || !a.BuildPhaseManaged ||
		device.Platform != job.Platform || device.Connection != "connected" || device.ConnectionID != a.ConnectionID ||
		device.ID != a.DeviceID || device.HardwareHash != a.HardwareHash || !hardwareHash.MatchString(a.HardwareHash) {
		return ErrVersionBuildUnsupported
	}
	if _, supported := s.Cloud.(versionBuildCloud); !supported {
		return ErrVersionBuildUnsupported
	}
	confirmation := requiresInstallConfirmation(job)
	canInstall := !j.BuildExecutionStarted && !j.InstallStarted && !j.BuildPreparationVerified && !job.BuildCheckOnly &&
		j.Checkpoint == 0 && j.PendingStep == "" && j.HandoffUntil == 0 && j.HandoffID == ""

	var checkpointErr error
	report := func(detail string) {
		if checkpointErr == nil {
			checkpointErr = s.recordBuildPreparation(ctx, j, detail)
		}
	}

	beforeInstall := func(actionCtx context.Context, deadline time.Time) error {
		if checkpointErr != nil {
			return checkpointErr
		}
		if !canInstall || j.InstallStarted {
			return ErrVersionBuildUnsupported
		}
		if confirmation {
			remaining := time.Until(deadline)
			limit := 10 * time.Minute
			if job.VersionConfig.InstallTimeoutMs != 0 {
				limit = time.Duration(job.VersionConfig.InstallTimeoutMs) * time.Millisecond
			}
			if remaining <= 0 || remaining > limit {
				return ErrVersionBuildUnsupported
			}
		}
		guard, cancel := context.WithTimeout(actionCtx, 5*time.Second)
		defer cancel()
		timing, err := s.Cloud.Renew(guard, a.Lease())
		if err != nil || !validBuildLease(timing) || guard.Err() != nil || ctx.Err() != nil {
			return ErrVersionBuildLease
		}
		next := *j
		next.InstallStarted = true
		if confirmation {
			next.BuildInstallDeadline = deadline.UnixMilli()
		}
		if err := s.Store.Save(&next); err != nil {
			return errors.Join(ErrVersionBuildCheckpoint, err)
		}
		*j = next
		if guard.Err() != nil {
			return ErrVersionBuildLease
		}
		return ctx.Err()
	}

	var deadline time.Time
	if j.BuildInstallDeadline > 0 && !j.BuildPreparationVerified && !j.BuildExecutionStarted && !job.BuildCheckOnly {
		deadline = time.UnixMilli(j.BuildInstallDeadline)
	}
	if err := s.Builds[job.Platform].PrepareVersionBuild(ctx, device, job, canInstall, deadline, beforeInstall, report); err != nil {
		return err
	}
	if job.Platform == protocol.Android {
		report("已核对安卓手机上安装的版本和 APK SHA-256。")
	}
	if checkpointErr != nil {
		return checkpointErr
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if requiresDataClear(job) && j.DataClear != "done" {
		if j.DataClear == "started" || j.BuildExecutionStarted || j.Checkpoint != 0 {
			return errDataClearUncertain
		}
		clear := s.Builds[protocol.Android].(versionDataClearer)
		err := clear.ClearVerifiedData(ctx, device, job, func(actionCtx context.Context) error {
			timing, err := s.Cloud.Renew(actionCtx, a.Lease())
			if err != nil || !validBuildLease(timing) || actionCtx.Err() != nil {
				return ErrVersionBuildLease
			}
			next := *j
			next.DataClear = "started"
			if err := s.Store.Save(&next); err != nil {
				return errors.Join(ErrVersionBuildCheckpoint, err)
			}
			*j = next
			return actionCtx.Err()
		})
		if err != nil {
			if j.DataClear == "started" {
				return errors.Join(errDataClearUncertain, err)
			}
			return err
		}
		next := *j
		next.DataClear = "done"
		if err := s.Store.Save(&next); err != nil {
			return errors.Join(ErrVersionBuildCheckpoint, err)
		}
		*j = next
		report("已按本批次要求清除指定测试应用的数据。")
		if checkpointErr != nil {
			return checkpointErr
		}
	}
	if confirmation && !j.BuildPreparationVerified {
		next := *j
		next.BuildPreparationVerified = true
		if err := s.Store.Save(&next); err != nil {
			return errors.Join(ErrVersionBuildCheckpoint, err)
		}
		*j = next
	}
	return nil
}

func (s Service) beginVersionBuildCase(ctx context.Context, j *Journal) error {
	a := j.Assignment
	api, supported := s.Cloud.(versionBuildCloud)
	if !a.BuildPhaseManaged || !supportsManagedBuild(a.Job) || !supported ||
		(requiresInstallConfirmation(a.Job) && !j.BuildPreparationVerified) || (requiresDataClear(a.Job) && j.DataClear != "done") {
		return ErrVersionBuildUnsupported
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if j.BuildExecutionStarted {
		return nil
	}
	start, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	timing, err := api.BeginCase(start, a.Lease())
	if err != nil || !validBuildLease(timing) || start.Err() != nil {
		return ErrVersionBuildLease
	}
	next := *j
	next.BuildExecutionStarted = true
	if err := s.Store.Save(&next); err != nil {
		return errors.Join(ErrVersionBuildCheckpoint, err)
	}
	*j = next
	if start.Err() != nil {
		return ErrVersionBuildLease
	}
	return ctx.Err()
}

// Record the package manager's observation alongside the existing preparation receipts.
// A read error is diagnostic only. Uploaded builds already require exact verification.
func recordInstalledVersion(ctx context.Context, session Session, executor Executor, j *Journal) error {
	reader, ok := session.(interface {
		InstalledVersion(context.Context, string) (string, string, error)
	})
	job := j.Assignment.Job
	if !ok || job.Platform != protocol.Android {
		return nil
	}
	name, code, err := reader.InstalledVersion(ctx, job.AppID)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	message := "未读到手机当前的 Android 版本号。"
	if err == nil {
		message = shortText("手机实测版本 · "+name+" ("+code+")", 240)
	}
	if job.APKID != "" {
		if j.InstallStarted {
			message += " · 本次曾发起安装，已核对 APK "
		} else {
			message += " · 手机已有相同 APK，本次跳过安装 · SHA-256 "
		}
		message += job.APKID
	}
	for _, event := range j.Events {
		if event.Kind == "preparation" && event.Message == message {
			return nil
		}
	}
	if err := executor.start(j); err != nil {
		return err
	}
	return executor.append(j, "preparation", "", message, false)
}
