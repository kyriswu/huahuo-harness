// Package protocol defines the shared wire format used by the Harness Cloud.
package protocol

const (
	APIPrefix    = "/api/harness/v1"
	Prefix       = APIPrefix + "/runner/"
	Version      = 1
	MaxCaseSteps = 500
	Android      = "android"
	IOS          = "ios"

	DefaultIOSAppID     = "com.keyouxiang.huahuoai"
	DefaultAndroidAppID = "com.hangzhouchuda.huahuoai"
)

type Device struct {
	IdentityUnconfirmed  bool    `json:"-"` // ID was last verified on the same numeric ADB transport.
	ID                   string  `json:"id"`
	HardwareHash         string  `json:"hardwareHash,omitempty"`
	ConnectionID         string  `json:"connectionId"`
	Platform             string  `json:"platform"`
	Model                string  `json:"model"`
	Name                 string  `json:"name,omitempty"`
	NodeName             string  `json:"nodeName,omitempty"`
	OSVersion            string  `json:"osVersion,omitempty"`
	Connection           string  `json:"connection"`
	DebugTransport       string  `json:"debugTransport,omitempty"`
	Readiness            string  `json:"readiness"`
	Detail               string  `json:"detail,omitempty"`
	VerificationPhase    string  `json:"verificationPhase,omitempty"`
	SupportsBuildInstall bool    `json:"supportsBuildInstall,omitempty"`
	Screen               *Screen `json:"screen,omitempty"`
}

type ScreenUpdate struct {
	HardwareHash string `json:"hardwareHash"`
	ConnectionID string `json:"connectionId"`
	Screen       Screen `json:"screen"`
}
type Screen struct {
	UnlockedSinceBoot *bool  `json:"unlockedSinceBoot,omitempty"`
	PasscodeRequired  *bool  `json:"passcodeRequired,omitempty"`
	Display           string `json:"display"`
	Lock              string `json:"lock"`
	KeepAwake         string `json:"keepAwake"`
	ObservedAt        int64  `json:"observedAt"`
}

type ScreenRestoreRequest struct {
	RunID        string `json:"runId"`
	HardwareHash string `json:"hardwareHash"`
	ConnectionID string `json:"connectionId"`
	ReleaseToken string `json:"releaseToken,omitempty"`
}

type ScreenRestoreReply struct {
	Token string `json:"token,omitempty"`
	OK    bool   `json:"ok,omitempty"`
}

type Locator struct {
	Using string `json:"using"`
	Value string `json:"value"`
}

type ExternalCompletion struct {
	Mode    string  `json:"mode"`
	Surface Locator `json:"surface"`
}

type CasePermission struct {
	AfterProvesChoice bool   `json:"afterProvesChoice,omitempty"`
	Kind              string `json:"kind"`
	Choice            string `json:"choice"`
	RequirePrompt     bool   `json:"requirePrompt,omitempty"`
	Accuracy          string `json:"accuracy,omitempty"`
}

type CasePicker struct {
	Description string `json:"description,omitempty"`
	Kind        string `json:"kind"`
	Label       string `json:"label,omitempty"`
}

type Step struct {
	Alternative           *Locator        `json:"alternative,omitempty"`
	FirstSteps            int             `json:"firstSteps,omitempty"`
	SecondSteps           int             `json:"secondSteps,omitempty"`
	Permission            *CasePermission `json:"permission,omitempty"`
	Picker                *CasePicker     `json:"picker,omitempty"`
	ID                    string          `json:"id"`
	Action                string          `json:"action"`
	Target                Locator         `json:"target"`
	TimeoutMs             int64           `json:"timeoutMs"`
	ExpectedText          *string         `json:"expectedText,omitempty"`
	After                 *Locator        `json:"after,omitempty"`
	RepeatSafe            bool            `json:"repeatSafe,omitempty"`
	Purpose               string          `json:"purpose,omitempty"`
	Prompt                string          `json:"prompt,omitempty"`
	VerifyAction          bool            `json:"verifyAction,omitempty"`
	ManualVerification    string          `json:"manualVerification,omitempty"`
	CompletionDescription string          `json:"completionDescription,omitempty"`
	WaitMs                int64           `json:"waitMs,omitempty"`

	ExternalCompletion *ExternalCompletion `json:"externalCompletion,omitempty"`
}

type Alert struct {
	StepID       string `json:"stepId"`
	TextIncludes string `json:"textIncludes"`
	ButtonLabel  string `json:"buttonLabel"`
}

type Recovery struct {
	NavigationStepIDs  []string `json:"navigationStepIds,omitempty"`
	DiscoverNavigation bool     `json:"discoverNavigation,omitempty"`
	MaxAttempts        int      `json:"maxAttempts"`
	Reactivate         bool     `json:"reactivate"`
	BannerWaitMs       int64    `json:"bannerWaitMs"`
	Alerts             []Alert  `json:"alerts"`
	NavigationLabels   []string `json:"navigationLabels,omitempty"`
}

type Build struct {
	InstallMode      string `json:"installMode"`
	OSSURL           string `json:"ossUrl,omitempty"`
	TestFlightURL    string `json:"testflightUrl,omitempty"`
	FileHash         string `json:"fileHash,omitempty"`
	ExpectedVersion  string `json:"expectedVersion"`
	ExpectedBuild    string `json:"expectedBuild,omitempty"`
	Delivery         string `json:"delivery,omitempty"`
	InstallTimeoutMs int64  `json:"installTimeoutMs,omitempty"`
	ClearData        bool   `json:"clearData,omitempty"`
}

type DocumentScreenshotRequest struct {
	StartText string `json:"startText"`
	EndText   string `json:"endText"`
}

type GoalSpec struct {
	Capability string `json:"capability"`
	Tag        string `json:"tag"`
	Deadline   int64  `json:"deadline"`
}

type Job struct {
	Goal                     *GoalSpec                  `json:"goal,omitempty"`
	PublicDocumentScreenshot *DocumentScreenshotRequest `json:"publicDocumentScreenshot,omitempty"`
	BusinessContext          *BusinessContext           `json:"businessContext,omitempty"`
	RunID                    string                     `json:"runId"`
	Platform                 string                     `json:"platform"`
	DeviceID                 string                     `json:"deviceId,omitempty"`
	AppID                    string                     `json:"appId"`
	APKID                    string                     `json:"apkId,omitempty"`
	VersionConfig            *Build                     `json:"versionConfig,omitempty"`
	BuildCheckOnly           bool                       `json:"buildCheckOnly,omitempty"`
	CaseID                   string                     `json:"caseId"`
	CaseVersion              string                     `json:"caseVersion"`
	PolicyVersion            string                     `json:"policyVersion"`
	HumanWaitMs              int64                      `json:"humanWaitMs,omitempty"`
	Steps                    []Step                     `json:"steps"`
	Recovery                 Recovery                   `json:"recovery"`
}

type Assignment struct {
	ClaimRequestID    string `json:"claimRequestId,omitempty"`
	Job               Job    `json:"job"`
	DeviceID          string `json:"deviceId"`
	HardwareHash      string `json:"hardwareHash"`
	ConnectionID      string `json:"connectionId"`
	LeaseToken        string `json:"leaseToken"`
	LeaseExpiresAt    int64  `json:"leaseExpiresAt"`
	BuildPhaseManaged bool   `json:"buildPhaseManaged,omitempty"`
}

func (a Assignment) Lease() Lease { return Lease{RunID: a.Job.RunID, LeaseToken: a.LeaseToken} }

type Lease struct {
	RunID      string `json:"runId"`
	LeaseToken string `json:"leaseToken"`
}

type LeaseTiming struct {
	LeaseExpiresAt int64  `json:"leaseExpiresAt"`
	ServerTime     int64  `json:"serverTime"`
	ConnectionID   string `json:"connectionId,omitempty"`
}

type ResumeCheckpoint struct {
	Lease
	HardwareHash       string              `json:"hardwareHash"`
	ResumeID           string              `json:"resumeId"`
	Checkpoint         int                 `json:"checkpoint"`
	StepID             string              `json:"stepId"`
	SettlementOnly     bool                `json:"settlementOnly,omitempty"`
	VerifyAfterTap     bool                `json:"verifyAfterTap,omitempty"`
	HandoffObservation *HandoffObservation `json:"handoffObservation,omitempty"`
}

type ResumeGrant struct {
	LeaseTiming
	Settled    bool   `json:"settled,omitempty"`
	LeaseToken string `json:"leaseToken"`
}

type DiagnosticMoment struct {
	At     int64  `json:"at"`
	Signal string `json:"signal"`
}

// Diagnostic is bounded failure evidence delivered with the original event sequence.
type Diagnostic struct {
	Component    string             `json:"component"`
	Code         string             `json:"code"`
	Stage        string             `json:"stage"`
	ObservedAt   int64              `json:"observedAt"`
	EvidenceID   string             `json:"evidenceId,omitempty"`
	Signals      []string           `json:"signals,omitempty"`
	NativeErrors []string           `json:"nativeErrors,omitempty"`
	Timeline     []DiagnosticMoment `json:"timeline,omitempty"`
}

// HandoffRead records only changes between operator wait and runner recovery.
type HandoffRead struct {
	RequestID string `json:"requestId"`
	Phase     string `json:"phase"`
	At        int64  `json:"at"`
}

const (
	InstallAndroidDownload = "请在手机上下载本次测试 APK 并点「安装」。如果关掉了安装页，可从浏览器的下载记录重新打开 APK。"
	InstallAndroidConfirm  = "请在手机上核对测试包并点「安装」。如果系统提示还在，请返回安装确认页继续。"
	InstallTestFlight      = "请在 TestFlight 点「安装」或「更新」。如果关掉了页面，请从本次任务打开原邀请链接。"
)

type Event struct {
	BranchPath       string           `json:"branchPath,omitempty"`
	InstallPrompt    string           `json:"installPrompt,omitempty"`
	HandoffRead      *HandoffRead     `json:"handoffRead,omitempty"`
	CompletionSource string           `json:"completionSource,omitempty"`
	Transport        string           `json:"transport,omitempty"`
	Diagnostic       *Diagnostic      `json:"diagnostic,omitempty"`
	Sequence         int              `json:"sequence"`
	StepID           string           `json:"stepId,omitempty"`
	Kind             string           `json:"kind"`
	Message          string           `json:"message"`
	AppProcess       string           `json:"appProcess,omitempty"`
	RecoveryReceipt  *RecoveryReceipt `json:"recoveryReceipt,omitempty"`
}

type RecoveryReceipt struct {
	Round   int    `json:"round"`
	Outcome string `json:"outcome"`
}

type HandoffVisionRequest struct {
	RecheckRevision  int      `json:"recheckRevision,omitempty"`
	StepID           string   `json:"stepId"`
	DeviceID         string   `json:"deviceId"`
	RequestID        string   `json:"requestId"`
	CapturedAt       int64    `json:"capturedAt"`
	ScreenScope      string   `json:"screenScope"`
	Screenshot       []byte   `json:"screenshot"`
	NavigationLabels []string `json:"navigationLabels,omitempty"`
}

type VisionRequest struct {
	StepID           string   `json:"stepId"`
	Kind             string   `json:"kind"`
	Screenshot       []byte   `json:"screenshot"`
	RetainScreenshot bool     `json:"retainScreenshot,omitempty"`
	AlertText        string   `json:"alertText,omitempty"`
	Buttons          []string `json:"buttons,omitempty"`
	Round            int      `json:"round,omitempty"`
	Resume           bool     `json:"resume,omitempty"`
	PreviousOutcome  string   `json:"previousOutcome,omitempty"`
	NavigationLabels []string `json:"navigationLabels,omitempty"`
}

type VisionAssessment struct {
	Decision           string `json:"decision"`
	Disposition        string `json:"disposition,omitempty"`
	Reason             string `json:"reason"`
	ButtonLabel        string `json:"buttonLabel,omitempty"`
	TargetText         string `json:"targetText,omitempty"`
	RecheckIfUnchanged bool   `json:"recheckIfUnchanged,omitempty"`
}

type Result struct {
	Verdict          string `json:"verdict"`
	Message          string `json:"message"`
	StepID           string `json:"stepId,omitempty"`
	Screenshot       []byte `json:"screenshot,omitempty"`
	ScreenshotScope  string `json:"screenshotScope,omitempty"`
	PreparationIssue string `json:"preparationIssue,omitempty"`
}

type Preparation struct {
	DeviceID  string `json:"deviceId"`
	RequestID string `json:"requestId"`
}

type Heartbeat struct {
	SupportsWirelessReconnect bool          `json:"-"`
	FailedPlatforms           []string      `json:"-"` // An incomplete scan is not an empty device list.
	NodeName                  string        `json:"-"` // Metadata for the optional HTTP header.
	Devices                   []Device      `json:"devices"`
	HeldRuns                  []string      `json:"heldRuns,omitempty"`
	PreparedRequests          []Preparation `json:"preparedRequests,omitempty"`
}

type HeartbeatReply struct {
	WirelessReconnect     *WirelessReconnect `json:"wirelessReconnect,omitempty"`
	SupportsClaimReceipts bool               `json:"supportsClaimReceipts,omitempty"`
	Acknowledged          []string           `json:"acknowledged"`
	Preparations          []Preparation      `json:"preparations"`
	RecheckDeviceID       string             `json:"recheckDeviceId"`
	RecheckHardwareHashes []string           `json:"recheckHardwareHashes"`
}

type WirelessReconnect struct {
	Hold    []string `json:"hold"`
	Android []string `json:"android"`
	IOS     []string `json:"ios"`
}

type Claim struct {
	SupportsGoals       bool              `json:"-"`
	ClaimRequests       map[string]string `json:"claimRequests,omitempty"`
	SupportsClearData   bool              `json:"supportsClearData,omitempty"`
	BuildScope          string            `json:"buildScope,omitempty"`
	HardwareHashes      []string          `json:"hardwareHashes"`
	BuildHardwareHashes []string          `json:"buildHardwareHashes,omitempty"`
	SupportsBuildPhase  bool              `json:"supportsBuildPhase,omitempty"`
	SupportsTestFlight  bool              `json:"supportsTestFlight,omitempty"`
	SupportsHandoff     bool              `json:"supportsHandoff,omitempty"`

	SupportsExternalCompletion bool `json:"supportsExternalCompletion,omitempty"`
	SupportsManualVerification bool `json:"supportsManualVerification,omitempty"`
	SupportsPermissionChoice   bool `json:"supportsPermissionChoice,omitempty"`
}

type ClaimReply struct {
	Assignment *Assignment `json:"assignment"`
	ServerTime int64       `json:"serverTime"`
}

// HandoffObservation binds phone proof to the request that was open when it was read.
type HandoffObservation struct {
	RequestID  string `json:"requestId"`
	ObservedAt int64  `json:"observedAt"`
}

type Handoff struct {
	RecheckRevision int           `json:"recheckRevision,omitempty"`
	RequestID       string        `json:"requestId"`
	RunID           string        `json:"runId"`
	CaseID          string        `json:"caseId"`
	StepID          string        `json:"stepId"`
	DeviceID        string        `json:"deviceId"`
	Prompt          string        `json:"prompt"`
	State           string        `json:"state"`
	ExpiresAt       int64         `json:"expiresAt"`
	Reply           *HandoffReply `json:"reply,omitempty"`
}

type HandoffReply struct {
	Decision string `json:"decision"`
	Note     string `json:"note,omitempty"`
	Source   string `json:"source"`
}
