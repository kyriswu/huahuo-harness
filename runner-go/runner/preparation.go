package runner

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

var ErrUnlockRequired = errors.New("请解锁测试手机并保持亮屏")
var ErrPreparationRetry = errors.New("Runner 会自动复查。")

// A tool revision is independent of the Runner UI version and transport.
type toolProbe interface {
	PreparationKey(protocol.Device) string
	ProbeTools(context.Context, protocol.Device, func(string)) error
}

type preparationWork struct {
	device  protocol.Device
	request protocol.Preparation
	probe   DeviceProbe
	ctx     context.Context
	cancel  context.CancelFunc
	detail  string
}

func (w *preparationWork) matches(d protocol.Device) bool {
	return d.Connection == "connected" && !d.IdentityUnconfirmed && d.HardwareHash == w.device.HardwareHash &&
		d.ID == w.device.ID && d.ConnectionID == w.device.ConnectionID
}

func (w *preparationWork) granted(hb protocol.HeartbeatReply) bool {
	if w.request.RequestID != "" {
		return slices.Contains(hb.Preparations, w.request)
	}
	return hb.RecheckDeviceID == w.device.ID
}

func failedToolCheck(j Journal) bool {
	if j.Result == nil || j.Result.Verdict == "passed" || j.Result.Verdict == "failed" {
		return false
	}
	for _, e := range j.Events {
		if e.StepID != "" && j.Result.StepID != "" && e.StepID != j.Result.StepID {
			continue
		}
		d := e.Diagnostic
		if d != nil && (d.Component == "uiautomator2" || d.Component == "wda" || d.Code == "session-prepare-failed" || d.Code == "session-lost" ||
			d.Code == "session-open-failed" && j.Assignment.Job.Platform == protocol.IOS) {
			return true
		}
	}
	return false
}

type devicePreparation struct {
	ToolKey          string `json:"toolKey,omitempty"`
	ToolsVerified    bool   `json:"toolsVerified,omitempty"`
	RetryAt          int64  `json:"retryAt,omitempty"`
	WaitingForUnlock bool   `json:"waitingForUnlock,omitempty"`
	ConnectionID     string `json:"connectionId"`
	Readiness        string `json:"readiness"`
	Detail           string `json:"detail,omitempty"`
	checked          bool
}

func (s *JournalStore) savePreparation(id string, receipt devicePreparation) error {
	if !hardwareHash.MatchString(id) {
		return errors.New("device preparation requires a verified hardware ID")
	}
	return s.write(filepath.Join(s.dir, "device-"+id+".json"), receipt)
}

func (s *JournalStore) loadPreparations() (map[string]devicePreparation, error) {
	files, err := filepath.Glob(filepath.Join(s.dir, "device-*.json"))
	if err != nil {
		return nil, err
	}
	receipts := make(map[string]devicePreparation, len(files))
	for _, path := range files {
		id := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(path), "device-"), ".json")
		if !hardwareHash.MatchString(id) {
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		var receipt devicePreparation
		if len(data) > 4096 || json.Unmarshal(data, &receipt) != nil || receipt.ConnectionID == "" ||
			(receipt.Readiness != "ready" && receipt.Readiness != "blocked") {
			log.Printf("Ignoring an unreadable device preparation receipt for %s", id[:12])
			continue
		}
		receipt.checked = receipt.Readiness == "ready" && receipt.ToolsVerified || receipt.RetryAt != 0
		receipts[id] = receipt
	}
	return receipts, nil
}

func probePreparation(ctx context.Context, device protocol.Device, probe DeviceProbe, previous devicePreparation, manual bool, report func(string)) devicePreparation {
	receipt := devicePreparation{ConnectionID: device.ConnectionID, Readiness: "ready", checked: true}
	tools, configured := probe.(toolProbe)
	if configured {
		receipt.ToolKey = tools.PreparationKey(device)
		receipt.ToolsVerified = receipt.ToolKey != "" && receipt.ToolKey == previous.ToolKey && previous.ToolsVerified && !manual
	}
	var err error
	if receipt.ToolKey == "" || receipt.ToolsVerified {
		check, stop := context.WithTimeout(ctx, 8*time.Second)
		err = probe.Probe(check, device)
		stop()
	}
	if receipt.ToolKey != "" && (!receipt.ToolsVerified || err != nil && !errors.Is(err, ErrUnlockRequired)) {
		// If the cheap route check discovers a missing helper, repair it under
		// this same exclusive grant before considering the device ready.
		check, stop := context.WithTimeout(ctx, 4*time.Minute)
		err = tools.ProbeTools(check, device, report)
		stop()
		receipt.ToolsVerified = err == nil
	}
	if err != nil {
		receipt.Readiness = "blocked"
		receipt.WaitingForUnlock = errors.Is(err, ErrUnlockRequired)
		receipt.Detail = shortText(strings.Join(strings.Fields(err.Error()), " "), 235)
		if !receipt.WaitingForUnlock && errors.Is(err, ErrPreparationRetry) {
			delay := time.Minute
			if previous.RetryAt != 0 && previous.Detail == receipt.Detail {
				delay = 5 * time.Minute
			}
			receipt.RetryAt = time.Now().Add(delay).UnixMilli()
		}
	}
	return receipt
}

func readyAfterUnlock(d *protocol.Device) bool {
	screen := d.Screen
	if screen == nil || screen.Lock == "locked" ||
		(screen.UnlockedSinceBoot != nil && !*screen.UnlockedSinceBoot) ||
		(screen.PasscodeRequired != nil && *screen.PasscodeRequired) {
		return false
	}
	age := time.Since(time.UnixMilli(screen.ObservedAt))
	if age < 0 || age >= 30*time.Second {
		return false
	}
	switch d.Platform {
	case protocol.Android:
		// Match the actual Android probe: an unreadable display is not evidence of waking.
		return screen.Display == "on" && screen.Lock == "unlocked"
	case protocol.IOS:
		// An idle iPhone without a WDA session may only report CoreDevice's passcode flag.
		return screen.Lock == "unlocked" || (screen.PasscodeRequired != nil && !*screen.PasscodeRequired)
	default:
		return false
	}
}

// A paired iPhone keeps its UDID across networks. An Android phone can also
// reuse a port. A confirmed disconnect invalidates the check on either route.
func invalidateOfflinePreparations(reports []protocol.Device, prepared map[string]devicePreparation) {
	for _, device := range reports {
		receipt, ok := prepared[device.ID]
		if ok && receipt.checked && device.Connection == "offline" &&
			device.HardwareHash == device.ID && device.ConnectionID == receipt.ConnectionID {
			receipt.checked = false
			prepared[device.ID] = receipt
		}
	}
}

// Mark at most one phone per heartbeat. The Cloud grants the hardware check
// before a reconnect, reviewed lease or confirmed unlock can trigger the probe.
func reconcilePreparation(d *protocol.Device, receipt devicePreparation, forced, canRequest bool, required string) bool {
	if d.Connection != "connected" || d.ID != d.HardwareHash || d.IdentityUnconfirmed ||
		(receipt.ConnectionID == "" && required == "") {
		return false
	}
	needs := required != receipt.ToolKey || receipt.ConnectionID != d.ConnectionID || !receipt.checked && !receipt.WaitingForUnlock ||
		receipt.Readiness == "ready" && forced ||
		receipt.RetryAt > 0 && time.Now().UnixMilli() >= receipt.RetryAt ||
		receipt.WaitingForUnlock && readyAfterUnlock(d)
	if needs {
		if canRequest {
			d.Readiness = "unverified"
			d.VerificationPhase = "checking"
			return true
		}
		// An already journaled offer can finish admission on its verified
		// route. The scheduler excludes this hardware from all new claims.
		if receipt.ConnectionID == d.ConnectionID && receipt.Readiness == "ready" {
			d.Readiness = receipt.Readiness
		}
		return false
	}
	if receipt.ConnectionID == d.ConnectionID {
		d.Readiness, d.Detail = receipt.Readiness, receipt.Detail
	}
	return false
}
