package android

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Android vendors can freeze the UID cgroup independently of ActivityManager.
// Accept only the kernel cgroup of the actual helper process on this device.
var helperCgroup = regexp.MustCompile(`^0::(/(?:apps/)?uid_[0-9]+/pid_([0-9]+))$`)

func helperCgroupEvents(raw, pid string) string {
	for _, line := range strings.Split(raw, "\n") {
		match := helperCgroup.FindStringSubmatch(strings.TrimSpace(line))
		if match != nil && match[2] == pid {
			return "/sys/fs/cgroup" + match[1] + "/cgroup.events"
		}
	}
	return ""
}

func kernelFrozenValue(raw string) string {
	for _, line := range strings.Split(raw, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "frozen" {
			return fields[1]
		}
	}
	return ""
}

func (s *Session) frozenHelper(ctx context.Context) string {
	pid := s.helperPID(ctx)
	if pid == "" {
		return ""
	}
	if state, ok := s.kernelHelperState(ctx, pid); ok && state == "1" {
		return pid
	}
	return ""
}

func (s *Session) kernelHelperState(ctx context.Context, pid string) (string, bool) {
	if !validTransport(pid) {
		return "", false
	}
	group, err := s.command(ctx, smallLimit, commandTimeout, "shell", "cat", "/proc/"+pid+"/cgroup")
	if err != nil {
		return "", false
	}
	path := helperCgroupEvents(string(group), pid)
	if path == "" {
		return "", false
	}
	events, err := s.command(ctx, smallLimit, commandTimeout, "shell", "cat", path)
	if err != nil || s.helperPID(ctx) != pid || s.Verify(ctx) != nil {
		return "", false
	}
	state := kernelFrozenValue(string(events))
	return state, state == "0" || state == "1"
}

const helperActivity = serverPackage + "/androidx.test.core.app.InstrumentationActivityInvoker$EmptyFloatingActivity"

type helperReceipt struct {
	owner, pid, session string
	wakePending         bool
	wakeAttempts        int
}

func (s *Session) rememberHelper(owner, pid, id string) {
	if !hashPattern.MatchString(owner) || !validTransport(pid) || !uiReference.MatchString(id) {
		return
	}
	d := s.driver
	d.helperMu.Lock()
	defer d.helperMu.Unlock()
	if d.helperReceipts == nil {
		d.helperReceipts = make(map[string]helperReceipt)
	}
	previous := d.helperReceipts[s.hardwareHash]
	receipt := helperReceipt{owner: owner, pid: pid, session: id}
	if previous.owner == owner {
		receipt.wakeAttempts = previous.wakeAttempts
		// A second cold connection must not pop the helper over and over.
		// Only a successful configuration of the same live session closes a
		// recovery episode and allows a later, independent freeze to be handled.
		if previous.wakePending && (previous.pid != pid || previous.session != id) {
			return
		}
	}
	d.helperReceipts[s.hardwareHash] = receipt
}

func (s *Session) reserveHelperWake(owner, pid, id string) string {
	d := s.driver
	d.helperMu.Lock()
	defer d.helperMu.Unlock()
	r := d.helperReceipts[s.hardwareHash]
	if !hashPattern.MatchString(owner) || r.owner != owner || r.pid != pid || r.session == "" || (id != "" && id != r.session) || r.wakePending || r.wakeAttempts >= 3 {
		return ""
	}
	r.wakePending = true
	r.wakeAttempts++
	d.helperReceipts[s.hardwareHash] = r
	return r.session
}

// Accept the actual Android Java command, never an enclosing shell whose
// arguments merely contain it. Competing instrumentation launchers are ambiguous.
func ownedWatcher(table []byte, owner string) bool {
	pid, err := helperWatcherPID(table, owner)
	return err == nil && pid != ""
}

func helperWatcherPID(table []byte, owner string) (string, error) {
	if !hashPattern.MatchString(owner) {
		return "", errForeignHelper
	}
	var pid string
	for _, line := range strings.Split(string(table), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 || !validTransport(fields[0]) || !validTransport(fields[1]) {
			continue
		}
		argv := fields[2:]
		switch strings.TrimPrefix(argv[0], "/system/bin/") {
		case "app_process", "app_process32", "app_process64":
		default:
			continue
		}
		if argv[1] != "/system/bin" || argv[2] != "com.android.commands.am.Am" || argv[3] != "instrument" {
			continue
		}
		if !slices.Contains(argv, instrument) {
			continue
		}
		want := []string{"instrument", "-w", "-e", "disableAnalytics", "true", "-e", ownerCapability, owner, instrument}
		if pid != "" || fields[0] == "1" || !slices.Equal(argv[3:], want) {
			return "", errForeignHelper
		}
		pid = fields[0]
	}
	return pid, nil
}

type foregroundTask struct{ component, task string }

var resumedTask = regexp.MustCompile(`^ActivityRecord\{\S+\s+u\d+\s+([^/\s}]+/[^\s}]+)\s+t(\d+)(?:[\s}])`)

func (s *Session) foregroundTask(ctx context.Context) (foregroundTask, error) {
	raw, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "activities")
	if err != nil {
		return foregroundTask{}, err
	}
	app := readForeground(raw)
	if app == "" {
		return foregroundTask{}, ErrForeground
	}
	var current foregroundTask
	// Android may expose multiple topResumedActivity entries. Accept only
	// an unambiguous component and task for the already resolved foreground app.
	for _, pattern := range []*regexp.Regexp{topActivity, oldActivity} {
		for _, row := range pattern.FindAllSubmatch(raw, -1) {
			m := resumedTask.FindStringSubmatch(strings.TrimSpace(string(row[1])))
			if len(m) != 3 || !strings.HasPrefix(m[1], app+"/") {
				continue
			}
			next := foregroundTask{m[1], m[2]}
			if !component.MatchString(next.component) || !validTransport(next.task) || current.component != "" && current != next {
				return foregroundTask{}, ErrForeground
			}
			current = next
		}
	}
	if current.component == "" {
		return current, ErrForeground
	}
	return current, nil
}

// Wake this case's UI helper once by foregrounding only its built-in, empty
// activity. Bringing the exact original task back preserves its navigation stack.
func (s *Session) recoverStalledHelper(ctx context.Context, u *extendedUI, pid string) (string, error) {
	if pid == "" || s.caseOwner != u.owner || s.helperPID(ctx) != pid {
		return "", errForeignHelper
	}
	proc, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "ps", "-A", "-o", "PID,PPID,ARGS")
	if err != nil || !ownedWatcher(proc, u.owner) {
		return "", errors.New("无法核实测试助手属于当前用例")
	}
	original, err := s.helperWakeTarget(ctx, u.app)
	if err != nil {
		return "", err
	}
	// Kernel evidence is optional diagnostic context. Some devices report
	// a different freezer, or expose no state to an ordinary shell.
	evidence, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
	frozen := s.frozenHelper(evidence) == pid
	cancel()
	if err := s.Verify(ctx); err != nil {
		return "", err
	}
	if s.helperPID(ctx) != pid {
		return "", errForeignHelper
	}
	expected := s.reserveHelperWake(u.owner, pid, u.id)
	if expected == "" {
		return "", errors.New("原辅助会话无法核实，或本轮恢复已尝试")
	}
	s.helperRecoveryNote = "测试助手连续无响应，已尝试恢复当前用例的连接。"
	if frozen {
		s.helperRecoveryNote = "系统记录了测试助手冻结，已尝试恢复当前用例的连接。"
	}
	if err := s.wakeHelperTask(ctx, original); err != nil {
		return "", err
	}
	id, err := u.ownedSession(ctx, u.app, u.owner)
	if err != nil {
		return "", err
	}
	if id != expected || s.helperPID(ctx) != pid {
		return "", errForeignHelper
	}
	if err := s.Verify(ctx); err != nil {
		return "", err
	}
	if front, err := s.foregroundTask(ctx); err != nil || front != original {
		return "", ErrForeground
	}
	s.helperRecoveryNote += " 已核对原设备、原应用和同一会话。"
	return id, nil
}

func (s *Session) helperWakeTarget(ctx context.Context, app string) (foregroundTask, error) {
	power, err := s.ScreenPower(ctx)
	if err != nil || power.Display != "on" || power.Lock != "unlocked" {
		return foregroundTask{}, errors.New("手机未确认亮屏解锁，已保留现场")
	}
	original, err := s.foregroundTask(ctx)
	if err != nil || !strings.HasPrefix(original.component, app+"/") {
		return foregroundTask{}, errors.New("被测 App 当前不在前台，已保留现场")
	}
	return original, nil
}

func (s *Session) wakeHelperTask(ctx context.Context, original foregroundTask) error {
	output, launchErr := s.command(ctx, smallLimit, 5*time.Second, "shell", "am", "start", "-W", "--activity-no-history", "-n", "'"+helperActivity+"'")
	// Even if the adb reply was lost, restore only when our own floating
	// component is still showing. Never navigate away from a new user screen.
	// The recovery context remains lease-bound, including cleanup.
	front, err := s.foregroundTask(ctx)
	if err != nil {
		return errors.New("辅助浮层唤醒后无法核实当前前台")
	}
	if front != original {
		if front.component != helperActivity {
			return errors.New("前台已变化，已保留当前页面；请返回原应用")
		}
		power, err := s.ScreenPower(ctx)
		if err != nil || power.Lock != "unlocked" || power.Display != "on" {
			return errors.New("手机已锁屏，未恢复原任务")
		}
		front, err = s.foregroundTask(ctx)
		if err != nil || front.component != helperActivity {
			return errors.New("辅助浮层已离开前台，未切换任务")
		}
		if err = s.Verify(ctx); err != nil {
			return err
		}
		if _, err = s.command(ctx, smallLimit, commandTimeout, "shell", "am", "task", "focus", original.task); err != nil {
			return errors.New("未能将原应用任务恢复到前台")
		}
		deadline := time.NewTimer(1800 * time.Millisecond)
		defer deadline.Stop()
		for {
			current, readErr := s.foregroundTask(ctx)
			if readErr == nil && current == original {
				break
			}
			if readErr == nil && current.component != helperActivity {
				return errors.New("恢复后前台与原应用任务不符，已保留现场")
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-deadline.C:
				return errors.New("原应用任务恢复超时")
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	if launchErr != nil || !strings.Contains(string(output), "Status: ok") {
		return errors.New("系统未确认启动辅助浮层，已核对前台")
	}
	return nil
}

func (s *Session) TakeHelperRecoveryNote() string {
	note := s.helperRecoveryNote
	s.helperRecoveryNote = ""
	return note
}
