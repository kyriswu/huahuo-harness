package android

import (
	"context"
	"os/exec"
	"strings"

	"huahuo.dev/harness/runner/platform/screenstream"
)

var screenEventTags = []string{"wm_set_keyguard_shown", "power_screen_state", "screen_toggled", "uc_finish_user_unlocked", "am_switch_user"}

func (s *Session) WatchScreen(ctx context.Context, notify func()) error {
	if err := s.Verify(ctx); err != nil {
		return err
	}
	args := []string{"-t", s.transportID, "logcat", "-b", "events", "-v", "tag", "-T", "1"}
	for _, tag := range screenEventTags {
		args = append(args, tag+":I")
	}
	args = append(args, "*:S")
	match := func(line string) bool {
		header, _, ok := strings.Cut(line, ":")
		if !ok {
			return false
		}
		_, tag, ok := strings.Cut(header, "/")
		if !ok {
			return false
		}
		for _, wanted := range screenEventTags {
			if strings.TrimSpace(tag) == wanted {
				return true
			}
		}
		return false
	}
	return screenstream.Observe(exec.CommandContext(ctx, s.driver.options.ADBPath, args...), match, notify)
}

func (s *Session) UnlockedSinceBoot(ctx context.Context) *bool {
	user, err := s.currentUser(ctx)
	if err != nil {
		return nil
	}
	output, err := s.command(ctx, smallLimit, commandTimeout, "shell", "am", "get-started-user-state", user)
	if err != nil {
		return nil
	}
	state := strings.TrimSpace(string(output))
	switch state {
	case "RUNNING_UNLOCKED", "RUNNING_LOCKED", "RUNNING_UNLOCKING":
		unlocked := state == "RUNNING_UNLOCKED"
		return &unlocked
	}
	return nil
}
