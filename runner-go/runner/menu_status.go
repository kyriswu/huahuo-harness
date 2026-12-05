package runner

import (
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"sync"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

// MenuStatus is a local projection of observations already made by the runner.
// It has no credentials, screenshots, user input or network requests.
type MenuStatus struct {
	Mode, Badge, Title, Task, Hint, Devices, Instruction, Completion string
	IPhone, Android                                                  MenuPlatformStatus
	IncludesIPad, BindingRejected                                    bool
	Rows                                                             []MenuDeviceProgress
	Notice                                                           string
}
type MenuDeviceProgress struct {
	Name, Case, Step, State, Instruction, Completion string
	Done, Total                                      int
}
type MenuPlatformStatus struct {
	Working, Connected int
	Names              string
}
type menuTask struct {
	id, hardware, name, step, verdict, paused string
	deviceName, instruction, completion       string
	current, done, total                      int
	waiting, installing                       bool
	order                                     uint64
}
type MenuMonitor struct {
	mu                                                  sync.Mutex
	present                                             func(MenuStatus)
	devices                                             map[string]protocol.Device
	tasks                                               map[string]*menuTask
	nextOrder                                           uint64
	preparing                                           string
	cloudFailed, inventoryFailed, bindingRejected, seen bool
	last                                                MenuStatus
}

func NewMenuMonitor(present func(MenuStatus)) *MenuMonitor {
	return &MenuMonitor{present: present, tasks: make(map[string]*menuTask)}
}
func (m *MenuMonitor) inventory(devices []protocol.Device, cloudErr, inventoryErr error) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.devices = make(map[string]protocol.Device, len(devices))
	for _, d := range devices {
		if d.Connection == "connected" {
			id := d.HardwareHash
			if id == "" {
				id = d.ID
			}
			m.devices[id] = d
		}
	}
	m.seen = true
	m.cloudFailed = cloudErr != nil
	var status *cloud.StatusError
	m.bindingRejected = errors.As(cloudErr, &status) && status.Status == http.StatusUnauthorized
	m.inventoryFailed = inventoryErr != nil
	m.render()
}
func (m *MenuMonitor) preparation(d *protocol.Device) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.preparing = ""
	if d != nil {
		m.preparing = deviceLabel(*d)
	}
	m.render()
}
func (m *MenuMonitor) journal(j *Journal) {
	if m == nil {
		return
	}
	if j.CheckpointSettled {
		m.finished(j.Assignment.Job.RunID)
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	job := j.Assignment.Job
	t := menuTask{id: job.RunID, hardware: j.Assignment.HardwareHash, name: job.CaseID, total: len(job.Steps),
		current: j.Checkpoint + 1, done: min(max(0, j.Checkpoint), len(job.Steps)), waiting: j.HandoffUntil != 0, paused: j.PausedFor}
	previous := m.tasks[t.id]
	if previous != nil {
		t.order = previous.order
		t.deviceName = previous.deviceName
	} else {
		m.nextOrder++
		t.order = m.nextOrder
	}
	if t.deviceName == "" {
		t.deviceName = j.Assignment.ConnectionID
		if t.deviceName == "" {
			t.deviceName = j.Assignment.DeviceID
		}
	}
	if j.Checkpoint < t.total {
		step := job.Steps[j.Checkpoint]
		// Action verification must sample the phone before the operator is prompted.
		if step.Action == "handoff" && step.VerifyAction && j.HandoffID == "" {
			t.waiting = false
		}
		t.step = step.ID
		if t.waiting {
			t.instruction = strings.TrimSpace(step.Prompt)
			t.completion = handoffMenuProof(step)
			if step.Action == "handoff" && j.HandoffChallenge == "" {
				if hint := explicitHandoffOverlay(j.Events, step.ID); hint != "" {
					t.instruction = strings.TrimSpace(hint + " " + t.instruction)
				}
			}
			if j.HandoffChallenge != "" {
				t.instruction = (&HumanChallenge{Kind: j.HandoffChallenge}).Error()
				t.completion = "在手机上处理提示后回到花火，Runner 会继续核对原步骤。"
				if j.HandoffChallenge == "pairing-button" {
					t.completion = handoffMenuProof(step)
				}
				if j.HandoffChallenge == "picker" && step.Picker != nil {
					item := step.Picker.Label
					if item == "" {
						item = step.Picker.Description
					}
					if item != "" {
						t.instruction = "请回到测试 App 打开的系统选择器，按用例选择「" + shortText(item, 120) + "」。"
					}
				}
				if j.HandoffChallenge == manualVerificationKind {
					t.instruction = step.ManualVerification
					t.completion = "现场符合要求后，在网页后台点「确认并继续」。"
				}
				if j.HandoffChallenge == "membership" {
					t.completion = "请保留当前页面，在后台反馈账号和权益的核对结果。"
				}
			}
		}
	} else {
		t.current = t.total
	}
	if j.Result != nil {
		t.verdict = j.Result.Verdict
	} else if !j.BuildExecutionStarted && !j.BuildPreparationVerified {
		t.showInstallPrompt(j)
	}
	m.tasks[t.id] = &t
	m.render()
}
func (t *menuTask) showInstallPrompt(j *Journal) {
	job := j.Assignment.Job
	for i := len(j.Events) - 1; i >= 0; i-- {
		event := j.Events[i]
		if event.Kind == "started" {
			return
		}
		if event.Kind != "preparation" {
			continue
		}
		if event.InstallPrompt == "" {
			break
		}
		t.installing = true
		t.instruction = event.Message
		break
	}
	// Old saved waits also contain the original installation deadline.
	if !t.installing && j.BuildInstallDeadline > 0 && requiresInstallConfirmation(job) {
		t.installing = true
		t.instruction = protocol.InstallAndroidDownload
		if job.Platform == protocol.IOS {
			t.instruction = protocol.InstallTestFlight
		}
	}
	if !t.installing {
		return
	}
	t.step = "等待安装确认"
	t.completion = "看到安装完成即可，Runner 会核对指定 APK 后继续。"
	if job.VersionConfig != nil {
		build := job.VersionConfig
		t.completion = "安装指定版本 " + build.ExpectedVersion + " 后，Runner 会自动核对并继续。"
		if job.Platform == protocol.IOS {
			t.completion = "安装版本 " + build.ExpectedVersion + "（构建 " + build.ExpectedBuild + "）后，Runner 会自动核对并继续。"
		}
	}
}

func (m *MenuMonitor) finished(id string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.tasks, id)
	m.render()
}
func deviceLabel(d protocol.Device) string {
	if (d.Name == "iPhone" || d.Name == "iPad") && strings.HasPrefix(d.Model, d.Name+" ") {
		return d.Model
	}
	if d.Name != "" {
		return d.Name
	}
	if d.Model != "" {
		return d.Model
	}
	return d.Platform
}

// Old steps can have only the machine locator. Describe selector forms used by
// our planner and show the actual selector for other hand-authored cases.
var focusedInput = regexp.MustCompile(`^\(//(?:android\.widget\.EditText|XCUIElementTypeTextField|XCUIElementTypeSecureTextField)\)\[([1-9][0-9]*)\]\[@focused=(?:"true"|'true')\]$`)
var firstLabel = regexp.MustCompile(`^//\*\[@(?:text|label)=('[^']+'|"[^"]+")`)

// Only the planner's exact public label and its matching uniqueness guard are equivalent.
func exactPageXPath(value string) (selector, label string) {
	m := firstLabel.FindStringSubmatch(value)
	if m != nil {
		literal := m[1]
		for _, selector := range []string{
			"//*[@text=" + literal + " or @content-desc=" + literal + "]",
			"//*[@label=" + literal + " or @name=" + literal + " or @value=" + literal + "]",
		} {
			if value == selector || value == selector+"[count("+selector+")=1]" {
				return selector, literal[1 : len(literal)-1]
			}
		}
	}
	return "", ""
}

func handoffMenuProof(step protocol.Step) string {
	if description := strings.TrimSpace(step.CompletionDescription); description != "" {
		return description
	}
	if step.ExpectedText != nil {
		return "目标控件可见，显示的文字为「" + *step.ExpectedText + "」"
	}
	value := step.Target.Value
	if step.Target.Using == "xpath" {
		if m := focusedInput.FindStringSubmatch(value); m != nil {
			return "第 " + m[1] + " 个输入框获得焦点，框内出现光标"
		}
		if _, label := exactPageXPath(value); label != "" {
			return "页面上出现唯一一个标为「" + label + "」的控件"
		}
	}
	return "页面上有且仅有一个可见控件符合 " + step.Target.Using + "「" + value + "」"
}

func deviceLocked(screen *protocol.Screen) bool {
	return screen != nil && (screen.Lock == "locked" || (screen.PasscodeRequired != nil && *screen.PasscodeRequired))
}

func (m *MenuMonitor) render() {
	view := MenuStatus{Mode: "idle", Title: "当前空闲"}
	warn := func(title, hint string) {
		view.Mode = "attention"
		view.Badge = "!"
		view.Title = title
		view.Hint = hint
	}
	// Keep every independently resumable phone visible until its journal is removed.
	// Prefer actionable work and break ties by arrival order so heartbeats cannot shuffle it.
	var selected *menuTask
	// A phone can have an old journal as well as its current one during recovery.
	type activeTask struct {
		task  *menuTask
		state string
		rank  int
	}
	active := make(map[string]activeTask)
	selectedRank := 0
	selectedState := ""
	for _, t := range m.tasks {
		if d, ok := m.devices[t.hardware]; ok {
			t.deviceName = deviceLabel(d)
		}
		state, rank := m.taskState(t)
		if t.verdict == "" {
			old, exists := active[t.hardware]
			if !exists || rank > old.rank || (rank == old.rank && t.order < old.task.order) {
				active[t.hardware] = activeTask{t, state, rank}
			}
		}
		if selected == nil || rank > selectedRank || (rank == selectedRank && t.order < selected.order) {
			selected, selectedState, selectedRank = t, state, rank
		}
	}
	var blocked, iphoneNames, androidNames []string
	hasReadyDevice := false
	for id, d := range m.devices {
		name := deviceLabel(d)
		work, hasWork := active[id]
		working := hasWork && work.state != "disconnected"
		switch d.Platform {
		case protocol.IOS:
			iphoneNames = append(iphoneNames, name)
			view.IncludesIPad = view.IncludesIPad || strings.HasPrefix(d.Model, "iPad")
			if working {
				view.IPhone.Working++
			}
		case protocol.Android:
			androidNames = append(androidNames, name)
			if working {
				view.Android.Working++
			}
		}
		if !deviceLocked(d.Screen) {
			switch d.Readiness {
			case "ready":
				hasReadyDevice = true
			case "blocked":
				blocked = append(blocked, name)
			}
		}
	}
	ordered := make([]activeTask, 0, len(active))
	for _, work := range active {
		ordered = append(ordered, work)
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].task.order < ordered[j].task.order })
	for _, work := range ordered {
		t := work.task
		row := MenuDeviceProgress{Name: t.deviceName, Case: t.name, Step: t.step, Done: t.done, Total: t.total, State: work.state}
		switch work.state {
		case "handoff", "install":
			row.Instruction, row.Completion = t.instruction, t.completion
		case "locked":
			row.Instruction = "请解锁这台手机，Runner 会从当前步骤继续。"
			if t.installing {
				row.Instruction = "请解锁这台手机，再返回安装页面。"
				row.Completion = t.completion
			}
		case "disconnected":
			row.Instruction = "请用数据线或 Wi-Fi 将这台手机重新连到 Mac。"
		}
		view.Rows = append(view.Rows, row)
	}
	if m.seen && !m.inventoryFailed {
		sort.Strings(iphoneNames)
		sort.Strings(androidNames)
		view.IPhone.Connected, view.IPhone.Names = len(iphoneNames), strings.Join(iphoneNames, "、")
		view.Android.Connected, view.Android.Names = len(androidNames), strings.Join(androidNames, "、")
		view.Devices = fmt.Sprintf("已连接 %d 台设备 · %d 台工作中", len(m.devices), view.IPhone.Working+view.Android.Working)
	}
	if selected != nil {
		t := selected
		view.Mode = "working"
		view.Badge = fmt.Sprintf("%d/%d", t.current, t.total)
		view.Title = "正在执行 · 第 " + view.Badge + " 步"
		view.Task = t.name
		if t.step != "" {
			view.Task += " · " + t.step
		}
		if t.deviceName != "" {
			view.Task += " · " + t.deviceName
		}
		human := func(title, hint string) { view.Mode, view.Badge, view.Title, view.Hint = "human", "!", title, hint }
		switch selectedState {
		case "review":
			human("等待复核", "在后台核对这条用例的结果")
		case "upload":
			view.Title = "正在回传结果"
			view.Badge = "…"
		case "disconnected":
			warn("测试设备已断开", "请恢复 "+t.deviceName+" 与 Mac 的连接")
		case "locked":
			human("测试设备需要解锁", "请解锁 "+t.deviceName)
		case "install":
			human("等待安装确认", t.instruction)
		case "handoff":
			human("等待人工确认 · 第 "+view.Badge+" 步", "")
		}
		if t.waiting && t.verdict == "" {
			view.Task = "设备 · " + t.deviceName
			view.Instruction = t.instruction
			view.Completion = t.completion
		}
	} else if m.preparing != "" {
		view.Mode = "working"
		view.Badge = "…"
		view.Title = "正在准备设备"
		view.Task = m.preparing
	} else if !m.seen {
		view.Title = "正在连接后台"
	} else if m.inventoryFailed {
		warn("设备发现未完成", "检查数据线或无线配对，然后在首页核对设备")
	} else if len(blocked) > 0 {
		sort.Strings(blocked)
		warn("设备准备受阻", "打开网页版后台，查看这台设备的处理提示")
		view.Task = strings.Join(blocked, "、")
	} else if hasReadyDevice {
		view.Title = "设备就绪"
	}
	view.BindingRejected = m.bindingRejected
	if m.bindingRejected {
		warn("团队绑定已失效", "点「用团队账号绑定」，在浏览器重新确认这台 Mac。")
	} else if m.cloudFailed {
		if view.Mode == "human" || view.Mode == "attention" {
			if view.Hint != "" {
				view.Hint += " · "
			}
			view.Hint += "后台连接中断，Runner 正在重连"
		} else {
			warn("暂时连不上后台", "正在自动重连，请检查网络或后台地址")
		}
	}
	if selected != nil && selected.verdict == "" {
		if m.bindingRejected {
			view.Notice = view.Hint
		} else if m.cloudFailed {
			view.Notice = "与后台的连接中断，Runner 正在重连。"
		}
	} else if view.Mode != "idle" {
		view.Notice = strings.TrimSpace(strings.Join([]string{view.Task, view.Hint}, "\n"))
	}
	if !reflect.DeepEqual(view, m.last) {
		m.last = view
		m.present(view)
	}
}

// A physical interruption supersedes a pending on-phone instruction for the
// same phone. Across devices prefer actionable requests and active work over uploads.
func (m *MenuMonitor) taskState(t *menuTask) (string, int) {
	switch t.verdict {
	case "needs-review":
		return "review", 4
	case "": // Read current connectivity and the saved checkpoint.
	default:
		return "upload", 1
	}
	d, connected := m.devices[t.hardware]
	switch {
	case t.paused == "disconnected" || m.seen && !connected:
		return "disconnected", 3
	case t.paused == "locked" || deviceLocked(d.Screen):
		return "locked", 4
	case t.installing:
		return "install", 4
	case t.waiting:
		return "handoff", 4
	default:
		return "working", 2
	}
}
