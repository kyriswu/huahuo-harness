package android

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

const screenTimeoutKey = "screen_off_timeout"
const awakeTimeoutMS = 60 * 60 * 1000

var (
	ErrPowerSetting = errors.New("Android screen timeout setting could not be verified")
	displayPower    = regexp.MustCompile(`(?m)^[ \t]*Display Power:[ \t]*state=([A-Z_]+)[ \t]*\r?$`)
	screenProperty  = regexp.MustCompile(`(?m)^[ \t]*mScreenState=([A-Z_]+)[ \t]*\r?$`)
	keyguardState   = regexp.MustCompile(`(?m)^[ \t]*KeyguardServiceDelegate:?[ \t]*\r?\n((?:[ \t]+\w+=[^\r\n]*\r?\n?)+)`)
	keyguardScreen  = regexp.MustCompile(`(?m)^[ \t]*screenState=SCREEN_STATE_([A-Z_]+)[ \t]*\r?$`)
	keyguardShowing = regexp.MustCompile(`(?m)^[ \t]*showing=(true|false)[ \t]*\r?$`)
	trustLocked     = regexp.MustCompile(`\(current\):[ \t]*(?:\r?\n[ \t]+)?[^\r\n]*\bdeviceLocked=(0|1|false|true)\b`)
	userIDPattern   = regexp.MustCompile(`^(?:0|[1-9]\d{0,8})$`)
	timeoutPattern  = regexp.MustCompile(`^-?\d{1,10}$`)
)

type ScreenPower struct {
	Display string
	Lock    string
}

type AwakeOverride struct {
	UserID   string `json:"userId"`
	Original *int   `json:"original"`
	Applied  int    `json:"applied"`
}

func oneValue(text string, pattern *regexp.Regexp) string {
	value := ""
	for _, match := range pattern.FindAllStringSubmatch(text, -1) {
		if value != "" && value != match[1] {
			return ""
		}
		value = match[1]
	}
	return value
}

func readPower(power, trust, policy string) ScreenPower {
	report := ScreenPower{Display: "unknown", Lock: "unknown"}
	keyguard := ""
	if match := keyguardState.FindStringSubmatch(policy); len(match) == 2 {
		keyguard = match[1]
	}
	screen := oneValue(power, displayPower)
	if screen == "" {
		screen = oneValue(power, screenProperty)
	}
	if screen == "" {
		screen = oneValue(keyguard, keyguardScreen)
	}
	switch screen {
	case "ON":
		report.Display = "on"
	case "OFF":
		report.Display = "off"
	}
	showing := oneValue(keyguard, keyguardShowing)
	locked := oneValue(trust, trustLocked)
	if showing == "true" || locked == "1" || locked == "true" {
		report.Lock = "locked"
	} else if showing == "false" {
		report.Lock = "unlocked"
	}
	return report
}

func (s *Session) ScreenPower(ctx context.Context) (ScreenPower, error) {
	if err := s.Verify(ctx); err != nil {
		return ScreenPower{}, err
	}
	queries := [][]string{{"power"}, {"trust"}, {"window", "policy"}}
	output := make([]string, len(queries))
	var queriesDone sync.WaitGroup
	for index, query := range queries {
		queriesDone.Add(1)
		go func() {
			defer queriesDone.Done()
			value, err := s.command(ctx, 256*1024, commandTimeout, append([]string{"shell", "dumpsys"}, query...)...)
			if err == nil {
				output[index] = string(value)
			}
		}()
	}
	queriesDone.Wait()
	if err := s.Verify(ctx); err != nil {
		return ScreenPower{}, err
	}
	return readPower(output[0], output[1], output[2]), nil
}

func (s *Session) currentUser(ctx context.Context) (string, error) {
	output, err := s.command(ctx, smallLimit, commandTimeout, "shell", "am", "get-current-user")
	if err != nil {
		return "", err
	}
	user := strings.TrimSpace(string(output))
	if !userIDPattern.MatchString(user) {
		return "", ErrPowerSetting
	}
	return user, nil
}

func screenTimeout(user, action string, value *int) []string {
	args := []string{"shell", "settings", "--user", user, action, "system", screenTimeoutKey}
	if value != nil {
		args = append(args, strconv.Itoa(*value))
	}
	return args
}

func (s *Session) readScreenTimeout(ctx context.Context, user string) (*int, error) {
	output, err := s.command(ctx, smallLimit, commandTimeout, screenTimeout(user, "get", nil)...)
	if err != nil {
		return nil, err
	}
	value := strings.TrimSpace(string(output))
	if value == "null" {
		return nil, nil
	}
	if !timeoutPattern.MatchString(value) {
		return nil, ErrPowerSetting
	}
	parsed, err := strconv.ParseInt(value, 10, 32)
	if err != nil {
		return nil, ErrPowerSetting
	}
	number := int(parsed)
	return &number, nil
}

func sameTimeout(a, b *int) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func validOverride(change AwakeOverride) bool {
	return userIDPattern.MatchString(change.UserID) && change.Applied == awakeTimeoutMS &&
		(change.Original == nil || (*change.Original >= 0 && *change.Original < change.Applied))
}

// PrepareAwake reads the original setting. The caller persists the returned
// change before attempting ApplyAwake.
func (s *Session) PrepareAwake(ctx context.Context) (*AwakeOverride, error) {
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	user, err := s.currentUser(ctx)
	if err != nil {
		return nil, err
	}
	original, err := s.readScreenTimeout(ctx, user)
	if err != nil {
		return nil, err
	}
	if err := s.Verify(ctx); err != nil {
		return nil, err
	}
	if original != nil && (*original < 0 || *original >= awakeTimeoutMS) {
		return nil, nil
	}
	return &AwakeOverride{UserID: user, Original: original, Applied: awakeTimeoutMS}, nil
}

func (s *Session) ApplyAwake(ctx context.Context, change AwakeOverride) (bool, error) {
	if !validOverride(change) {
		return false, ErrPowerSetting
	}
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	user, err := s.currentUser(ctx)
	if err != nil || user != change.UserID {
		return false, err
	}
	current, err := s.readScreenTimeout(ctx, user)
	if err != nil || !sameTimeout(current, change.Original) {
		return false, err
	}
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	if _, err := s.command(ctx, smallLimit, commandTimeout, screenTimeout(user, "put", &change.Applied)...); err != nil {
		return false, err
	}
	applied, err := s.readScreenTimeout(ctx, user)
	if err != nil {
		return false, err
	}
	return sameTimeout(applied, &change.Applied), s.Verify(ctx)
}

// RestoreAwake reports complete cleanup when the setting already changed.
// A new setting from the operator or device policy is preserved.
func (s *Session) RestoreAwake(ctx context.Context, change AwakeOverride) (bool, error) {
	if !validOverride(change) {
		return false, ErrPowerSetting
	}
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	current, err := s.readScreenTimeout(ctx, change.UserID)
	if err != nil {
		return false, err
	}
	if err := s.Verify(ctx); err != nil {
		return false, err
	}
	if !sameTimeout(current, &change.Applied) {
		return true, nil
	}
	action := "put"
	if change.Original == nil {
		action = "delete"
	}
	if _, err := s.command(ctx, smallLimit, commandTimeout, screenTimeout(change.UserID, action, change.Original)...); err != nil {
		return false, err
	}
	restored, err := s.readScreenTimeout(ctx, change.UserID)
	if err != nil {
		return false, err
	}
	return !sameTimeout(restored, &change.Applied), s.Verify(ctx)
}
