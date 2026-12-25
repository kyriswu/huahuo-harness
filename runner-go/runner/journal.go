package runner

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"

	"huahuo.dev/harness/runner/protocol"
)

var safeID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
var hardwareHash = regexp.MustCompile(`^[a-f0-9]{64}$`)
var leaseToken = regexp.MustCompile(`^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$`)

type Journal struct {
	Goal                *GoalCheckpoint   `json:"goal,omitempty"`
	ExternalBaseline    *externalBaseline `json:"externalBaseline,omitempty"`
	ResumeID            string            `json:"resumeId,omitempty"` // Persisted before lease rotation so a lost response can be retried.
	PausedFor           string            `json:"pausedFor,omitempty"`
	InitialWindowLaunch bool              `json:"initialWindowLaunch,omitempty"` // Session creation failed before the initial app launch.
	WindowRecoveryUntil int64             `json:"windowRecoveryUntil,omitempty"`
	CheckpointSettled   bool              `json:"checkpointSettled,omitempty"` // Cloud confirmed the lost grant has no execution or review left.

	DataClear                string              `json:"dataClear,omitempty"`
	Assignment               protocol.Assignment `json:"assignment"`
	Checkpoint               int                 `json:"checkpoint"`
	InstallStarted           bool                `json:"installStarted,omitempty"`
	BuildInstallDeadline     int64               `json:"buildInstallDeadline,omitempty"`
	BuildPreparationVerified bool                `json:"buildPreparationVerified,omitempty"`
	BuildExecutionStarted    bool                `json:"buildExecutionStarted,omitempty"`
	Awake                    *ScreenAwakeReceipt `json:"awake,omitempty"`
	SessionID                string              `json:"sessionId,omitempty"`
	PickerRecovery           pickerRecovery      `json:"pickerRecovery,omitzero"`
	SystemChoiceReadOnly     bool                `json:"systemChoiceReadOnly,omitempty"` // Expired lease was renewed to verify an earlier tap.
	// A sent intent prevents replay. Only an acknowledged choice has a successful driver receipt.
	SystemChoice          string                       `json:"systemChoice,omitempty"`
	PendingTapProof       bool                         `json:"pendingTapProof,omitempty"`
	PendingAlert          bool                         `json:"pendingAlert,omitempty"`
	RecoveryAttempts      int                          `json:"recoveryAttempts,omitempty"`
	VisionRequested       bool                         `json:"visionRequested,omitempty"`
	VisualRecovery        VisualRecovery               `json:"visualRecovery,omitempty"`
	PendingStep           string                       `json:"pendingStep,omitempty"`
	HandoffOrigin         []string                     `json:"handoffOrigin,omitempty"`
	HandoffActionEvidence string                       `json:"handoffActionEvidence,omitempty"`
	HandoffProof          *protocol.HandoffObservation `json:"handoffProof,omitempty"`
	HandoffClockOffsetMs  int64                        `json:"handoffClockOffsetMs,omitempty"`
	HandoffUntil          int64                        `json:"handoffUntil,omitempty"`
	HandoffID             string                       `json:"handoffId,omitempty"`
	HandoffHomeAttempt    bool                         `json:"handoffHomeAttempt,omitempty"`
	HandoffHomeArrived    bool                         `json:"handoffHomeArrived,omitempty"`
	HandoffViewRevision   int                          `json:"handoffViewRevision,omitempty"`
	HandoffNavSent        string                       `json:"handoffNavSent,omitempty"`
	HandoffNavOrigin      string                       `json:"handoffNavOrigin,omitempty"`
	HandoffNavArrived     bool                         `json:"handoffNavArrived,omitempty"`
	HandoffViews          []string                     `json:"handoffViews,omitempty"`
	HandoffNavigation     bool                         `json:"handoffNavigation,omitempty"`
	HandoffPrevious       string                       `json:"handoffPrevious,omitempty"`
	HandoffTransitions    int                          `json:"handoffTransitions,omitempty"`
	HandoffChallenge      string                       `json:"handoffChallenge,omitempty"` // Retained until the original step is verified.
	Events                []protocol.Event             `json:"events,omitempty"`
	Result                *protocol.Result             `json:"result,omitempty"`
}

// Local to the current checkpoint. A dispatched navigation is never replayed.
type VisualRecovery struct {
	LocalRechecks    int             `json:"localRechecks,omitempty"`
	Seen             []recoveryScene `json:"seen,omitempty"`
	Round            int             `json:"round,omitempty"`
	AwaitingDecision bool            `json:"awaitingDecision,omitempty"`
	RequestOutcome   string          `json:"requestOutcome,omitempty"`
	Outcome          string          `json:"outcome,omitempty"`
	LastAction       string          `json:"lastAction,omitempty"`
	AppliedRound     int             `json:"appliedRound,omitempty"`
	Navigation       []string        `json:"navigation,omitempty"`
	Pending          bool            `json:"pending,omitempty"`
}

func (j *Journal) validate() error {
	a := j.Assignment
	if !a.Job.ValidNavigationStepIDs() {
		return errors.New("invalid live navigation checkpoint authorization")
	}
	if !j.ExternalBaseline.validFor(a) {
		return errors.New("invalid external outcome baseline")
	}
	if !safeID.MatchString(a.Job.RunID) || !hardwareHash.MatchString(a.HardwareHash) || a.DeviceID != a.HardwareHash ||
		(a.Job.DeviceID != "" && a.Job.DeviceID != a.HardwareHash) || !leaseToken.MatchString(a.LeaseToken) ||
		(len(a.Job.Steps) == 0 && a.Job.Goal == nil) || len(a.Job.Steps) > protocol.MaxCaseSteps || j.Checkpoint < 0 || j.Checkpoint > len(a.Job.Steps) {
		return errors.New("invalid execution journal")
	}
	// Until acceptance is durable, the assignment must be the only state.
	if a.ClaimRequestID != "" && (!leaseToken.MatchString(a.ClaimRequestID) || !reflect.DeepEqual(*j, Journal{Assignment: a})) {
		return errors.New("unaccepted offer contains execution state")
	}
	if a.Job.Goal != nil {
		spec := a.Job.Goal
		if (a.Job.Platform != protocol.Android && a.Job.Platform != protocol.IOS) || spec.Capability != "goal.v1" || !goalTag.MatchString(spec.Tag) ||
			spec.Deadline <= 0 || a.Job.DeviceID != a.HardwareHash || len(a.Job.Steps) != 0 || a.Job.APKID != "" ||
			a.Job.VersionConfig != nil || j.PendingStep != "" || j.PendingTapProof || j.Checkpoint != 0 || len(j.Events) != 0 {
			return errors.New("invalid goal journal")
		}
		return nil
	}
	if j.Goal != nil {
		return errors.New("unexpected goal checkpoint")
	}
	if (j.CheckpointSettled && (j.ResumeID == "" || j.Result == nil)) ||
		(j.ResumeID != "" && !leaseToken.MatchString(j.ResumeID)) || (j.PausedFor != "" && j.PausedFor != "locked" && j.PausedFor != "disconnected" && j.PausedFor != "window") ||
		j.WindowRecoveryUntil < 0 || (j.WindowRecoveryUntil != 0 && a.Job.Platform != protocol.IOS) || (j.PausedFor == "window" && j.WindowRecoveryUntil == 0) {
		return errors.New("journal checkpoint recovery is inconsistent")
	}
	if j.InitialWindowLaunch && (j.WindowRecoveryUntil == 0 || j.Checkpoint != 0 || j.PendingStep != "" || j.SessionID != "") {
		return errors.New("invalid initial launch recovery")
	}
	if j.SessionID != "" && !safeID.MatchString(j.SessionID) {
		return errors.New("journal session ID is inconsistent")
	}
	if j.BuildExecutionStarted && (!a.BuildPhaseManaged || !supportsManagedBuild(a.Job)) {
		return errors.New("journal build execution state is inconsistent")
	}
	confirmation := requiresInstallConfirmation(a.Job) && a.BuildPhaseManaged
	if j.BuildInstallDeadline < 0 || (j.BuildInstallDeadline != 0 &&
		(!confirmation || !j.InstallStarted || a.Job.BuildCheckOnly)) ||
		(j.BuildPreparationVerified && !confirmation) || (confirmation && j.BuildExecutionStarted && !j.BuildPreparationVerified) {
		return errors.New("journal install confirmation state is inconsistent")
	}
	if j.DataClear != "" && ((j.DataClear != "started" && j.DataClear != "done") || !requiresDataClear(a.Job) || !a.BuildPhaseManaged) {
		return errors.New("journal app data reset state is inconsistent")
	}
	if j.Awake != nil && (a.Job.Platform != protocol.Android || !j.Awake.valid()) {
		return errors.New("journal screen timeout receipt is inconsistent")
	}
	if j.SystemChoiceReadOnly && (!j.PendingTapProof || j.PendingStep == "") {
		return errors.New("read-only system choice has no pending tap")
	}
	if j.SystemChoice != "" && ((j.SystemChoice != "observed" && j.SystemChoice != "sent" && j.SystemChoice != "acknowledged") ||
		j.Checkpoint >= len(a.Job.Steps) || j.PendingStep == "" || !j.PendingTapProof ||
		(j.SystemChoice == "acknowledged" && a.Job.Steps[j.Checkpoint].Permission == nil) ||
		(a.Job.Steps[j.Checkpoint].Permission == nil && a.Job.Steps[j.Checkpoint].Picker == nil)) {
		return errors.New("invalid system choice checkpoint")
	}
	if j.RecoveryAttempts < 0 || j.RecoveryAttempts > 3 || (j.PendingAlert && j.PendingStep == "") {
		return errors.New("journal recovery state is inconsistent")
	}
	if len(j.HandoffViews) > 3 || j.HandoffViewRevision < 0 || j.HandoffNavigation && !hardwareHash.MatchString(j.HandoffNavOrigin) || j.HandoffNavSent != "" && (!j.HandoffNavigation || !HandoffNavigationLabel(j.HandoffNavSent)) || j.HandoffNavArrived && j.HandoffNavSent == "" {
		return errors.New("invalid handoff observation receipt")
	}
	for _, view := range j.HandoffViews {
		if !hardwareHash.MatchString(view) {
			return errors.New("invalid handoff observation digest")
		}
	}
	v := j.VisualRecovery
	if len(v.Seen) > v.Round || len(v.Seen) > 3 || v.LocalRechecks < 0 || v.LocalRechecks > 2 || (v.LocalRechecks != 0 && len(v.Seen) == 0) {
		return errors.New("invalid visual observation history in checkpoint")
	}
	for _, scene := range v.Seen {
		if !scene.valid() {
			return errors.New("invalid visual observation in checkpoint")
		}
	}
	if v.Round < 0 || v.Round > 3 || v.AppliedRound < 0 || v.AppliedRound > v.Round ||
		(v.AwaitingDecision && (v.Round == 0 || v.Pending || j.PendingStep != "")) ||
		len(v.Navigation) > v.Round || (v.Pending && (len(v.Navigation) == 0 || j.Checkpoint == len(a.Job.Steps))) {
		return errors.New("journal visual recovery state is inconsistent")
	}
	if j.PendingStep != "" && (j.Checkpoint == len(a.Job.Steps) || a.Job.Steps[j.Checkpoint].ID != j.PendingStep ||
		(!j.PendingAlert && a.Job.Steps[j.Checkpoint].Action != "tap" && a.Job.Steps[j.Checkpoint].Action != "typeText")) {
		return errors.New("journal has an inconsistent pending action")
	}
	if j.PendingTapProof && (j.PendingAlert || j.PendingStep == "" || a.Job.Steps[j.Checkpoint].After == nil) {
		return errors.New("journal tap proof is inconsistent")
	}
	if j.HandoffPrevious != "" && (j.HandoffChallenge == "" || !leaseToken.MatchString(j.HandoffPrevious) || j.HandoffPrevious == j.HandoffID) {
		return errors.New("journal has an inconsistent preceding handoff")
	}
	if j.HandoffChallenge != "" && (!knownChallenge(j.HandoffChallenge) || j.Checkpoint == len(a.Job.Steps) || a.Job.Steps[j.Checkpoint].Action == "handoff") {
		return errors.New("journal has an inconsistent challenge checkpoint")
	}
	if j.HandoffActionEvidence != "" && (j.HandoffUntil == 0 || handoffActionStart(j) == nil ||
		(j.HandoffActionEvidence != "start" && !(j.HandoffActionEvidence == "before-open" && j.HandoffID == "" && j.HandoffProof == nil) &&
			(j.HandoffActionEvidence != "transition" || j.HandoffProof == nil))) {
		return errors.New("journal has inconsistent handoff action evidence")
	}
	if p := j.HandoffProof; p != nil && (j.HandoffUntil <= 0 || !leaseToken.MatchString(p.RequestID) || p.RequestID != j.HandoffID || p.ObservedAt <= 0 || p.ObservedAt >= j.HandoffUntil+j.HandoffClockOffsetMs) {
		return errors.New("journal has an inconsistent handoff observation")
	}
	if j.HandoffUntil != 0 && (j.Checkpoint == len(a.Job.Steps) || (a.Job.Steps[j.Checkpoint].Action != "handoff" && j.HandoffChallenge == "")) {
		return errors.New("journal has an inconsistent handoff checkpoint")
	}
	next := 0
	for i, event := range j.Events {
		if event.Sequence != i+1 {
			return errors.New("journal event sequence is inconsistent")
		}
		if event.Kind == "step" {
			if next == len(a.Job.Steps) || event.StepID != a.Job.Steps[next].ID {
				return errors.New("journal step history is inconsistent")
			}
			next++
		}
	}
	if next != j.Checkpoint {
		return errors.New("journal step count is inconsistent")
	}
	return nil
}

type JournalStore struct {
	dir       string
	claimKeys map[string]string // Only the scheduler reads and rotates these intents.
	Menu      *MenuMonitor
}

func NewJournalStore(dir string) (*JournalStore, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &JournalStore{dir: dir}, nil
}

func (s *JournalStore) path(runID string) (string, error) {
	if !safeID.MatchString(runID) {
		return "", errors.New("invalid run ID")
	}
	return filepath.Join(s.dir, "run-"+runID+".json"), nil
}

// Reuse one intent per idle phone through empty polls, network errors and
// process restarts. Never rotate it before the offered run is durable.
func (s *JournalStore) claimRequests(groups ...[]string) (map[string]string, error) {
	if s.claimKeys == nil {
		s.claimKeys = make(map[string]string)
	}
	result := make(map[string]string)
	for _, ids := range groups {
		for _, id := range ids {
			key := s.claimKeys[id]
			if key == "" {
				path := filepath.Join(s.dir, "claim-"+id+".json")
				raw, err := os.ReadFile(path)
				switch {
				case errors.Is(err, os.ErrNotExist):
					var b [16]byte
					if _, err := rand.Read(b[:]); err != nil {
						return nil, err
					}
					b[6] = b[6]&0x0f | 0x40
					b[8] = b[8]&0x3f | 0x80
					key = fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
					if err := s.write(path, key); err != nil {
						return nil, err
					}
				case err != nil:
					return nil, err
				default:
					if err := json.Unmarshal(raw, &key); err != nil || !leaseToken.MatchString(key) {
						return nil, errors.New("invalid saved claim request")
					}
				}
				s.claimKeys[id] = key
			}
			result[id] = key
		}
	}
	return result, nil
}

func (s *JournalStore) retireClaim(a protocol.Assignment) error {
	if a.ClaimRequestID == "" {
		return nil
	}
	path := filepath.Join(s.dir, "claim-"+a.HardwareHash+".json")
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var key string
	if err := json.Unmarshal(raw, &key); err != nil {
		return err
	}
	if key != a.ClaimRequestID {
		return nil
	}
	if err := os.Remove(path); err != nil {
		return err
	}
	delete(s.claimKeys, a.HardwareHash)
	// Sync deletion before dispatch; a later power loss must never revive an
	// already consumed key once its run journal has been delivered and removed.
	dir, err := os.Open(s.dir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (s *JournalStore) Save(j *Journal) error {
	if err := j.validate(); err != nil {
		return err
	}
	path, err := s.path(j.Assignment.Job.RunID)
	if err != nil {
		return err
	}
	if err := s.write(path, j); err != nil {
		return err
	}
	s.Menu.journal(j)
	return nil
}

func (s *JournalStore) write(path string, value any) error {
	tmp, err := os.CreateTemp(s.dir, ".checkpoint-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err = json.NewEncoder(tmp).Encode(value); err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(s.dir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (s *JournalStore) Load() ([]Journal, error) {
	paths, err := filepath.Glob(filepath.Join(s.dir, "run-*.json"))
	if err != nil {
		return nil, err
	}
	sort.Strings(paths)
	journals := make([]Journal, 0, len(paths))
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		var j Journal
		if err := json.Unmarshal(raw, &j); err != nil {
			return nil, fmt.Errorf("cannot read Runner checkpoint %s: %w", filepath.Base(path), err)
		}
		if err := j.validate(); err != nil {
			return nil, fmt.Errorf("%s: %w", filepath.Base(path), err)
		}
		expectedPath, _ := s.path(j.Assignment.Job.RunID)
		if expectedPath != path {
			return nil, errors.New("journal run ID does not match its filename")
		}
		journals = append(journals, j)
	}
	return journals, nil
}

func (s *JournalStore) Remove(runID string) error {
	path, err := s.path(runID)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		return err
	}
	s.Menu.finished(runID)
	return nil
}
