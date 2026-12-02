package android

import (
	"context"
	"regexp"
	"strings"
)

// Only an existing, previously observed task of the same live application may be focused.
type HandoffAppTask struct {
	task foregroundTask
	app  string
	pid  int
}

func (s *Session) HandoffOrigin(ctx context.Context, app string) HandoffAppTask {
	if !validApp(app) || s.Verify(ctx) != nil {
		return HandoffAppTask{}
	}
	task, err := s.foregroundTask(ctx)
	if err != nil || !strings.HasPrefix(task.component, app+"/") {
		return HandoffAppTask{}
	}
	return HandoffAppTask{task: task, app: app, pid: s.ObserveAppProcess(ctx, app).PID}
}

var ownedActivity = regexp.MustCompile(`ActivityRecord\{\S+\s+u\d+\s+([^/\s}]+/[^\s}]+)\s+t(\d+)(?:[\s}])`)
var focusedWindow = regexp.MustCompile(`(?m)^\s*mCurrentFocus=Window\{\S+\s+u\d+\s+([^\s}]+)`)

func sameComponent(first, second string) bool {
	normalize := func(s string) string {
		p, c, ok := strings.Cut(s, "/")
		if !ok || !component.MatchString(s) {
			return ""
		}
		if strings.HasPrefix(c, ".") {
			c = p + c
		}
		return p + "/" + c
	}
	a := normalize(first)
	return a != "" && a == normalize(second)
}
func (s *Session) atHandoffHome(ctx context.Context, home string) bool {
	f, err := s.foregroundTask(ctx)
	if err != nil || !sameComponent(f.component, home) {
		return false
	}
	window, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "window", "windows")
	if err != nil {
		return false
	}
	focused := focusedWindow.FindAllSubmatch(window, -1)
	return len(focused) == 1 && sameComponent(home, string(focused[0][1]))
}
func (s *Session) RestoreHandoffTask(ctx context.Context, origin HandoffAppTask, reserve func() error) (bool, error) {
	if origin.task.task == "" || origin.pid == 0 || s.Verify(ctx) != nil {
		return false, nil
	}
	power, err := s.ScreenPower(ctx)
	if err != nil || power.Lock != "unlocked" || power.Display != "on" {
		return false, err
	}
	resolved, err := s.command(ctx, smallLimit, commandTimeout, "shell", "cmd", "package", "resolve-activity", "--brief", "--user", "current", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.HOME")
	if err != nil {
		return false, err
	}
	lines := strings.Split(strings.TrimSpace(string(resolved)), "\n")
	home := strings.TrimSpace(lines[len(lines)-1])
	if !component.MatchString(home) || !s.atHandoffHome(ctx, home) || s.ObserveAppProcess(ctx, origin.app).PID != origin.pid {
		return false, nil
	}
	// A task can contain an activity from a different app (e.g. bank/identity flow).
	// Refuse to foreground it if any activity on its stack has another owner.
	records, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "activities")
	if err != nil {
		return false, err
	}
	seen := false
	for _, m := range ownedActivity.FindAllSubmatch(records, -1) {
		if string(m[2]) != origin.task.task {
			continue
		}
		if !strings.HasPrefix(string(m[1]), origin.app+"/") {
			return false, nil
		}
		seen = seen || sameComponent(origin.task.component, string(m[1]))
	}
	if !seen || !s.atHandoffHome(ctx, home) || ctx.Err() != nil {
		return false, nil
	}
	power, err = s.ScreenPower(ctx)
	if err != nil || power.Lock != "unlocked" || power.Display != "on" {
		return false, err
	}
	if s.Verify(ctx) != nil || !s.atHandoffHome(ctx, home) {
		return false, nil
	}
	if err := reserve(); err != nil {
		return false, err
	}
	_, err = s.command(ctx, smallLimit, commandTimeout, "shell", "am", "task", "focus", origin.task.task)
	return err == nil, err
}
