package android

import (
	"context"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Both timestamps are read from the phone in its local time. This comparison
// does not depend on the workstation and phone clocks agreeing.
type AppProcess struct {
	PID      int
	observed time.Time
}

func (s *Session) ObserveAppProcess(ctx context.Context, appID string) AppProcess {
	if !validApp(appID) || s.Verify(ctx) != nil {
		return AppProcess{}
	}
	// Sample at session open and on reactivation only. pidof emits more than
	// one PID for ambiguous matches (e.g. multiple Android profiles).
	raw, err := s.command(ctx, smallLimit, commandTimeout, "shell", "date", "+%Y-%m-%dT%H:%M:%S", "&&", "pidof", appID)
	fields := strings.Fields(string(raw))
	if err != nil || len(fields) != 2 {
		return AppProcess{}
	}
	pid, err := strconv.Atoi(fields[1])
	if err != nil || pid <= 1 {
		return AppProcess{}
	}
	at, _ := time.Parse("2006-01-02T15:04:05", fields[0])
	return AppProcess{PID: pid, observed: at}
}

var exitTimestamp = regexp.MustCompile(`\btimestamp=(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?)`)
var exitPID = regexp.MustCompile(`\bpid=(\d+)\b`)
var exitProcess = regexp.MustCompile(`\bprocess=([^\s}]+)`)
var exitReason = regexp.MustCompile(`\breason=(\d+)\b`)

func (s *Session) AppExitReason(ctx context.Context, appID string, previous, current AppProcess) string {
	if !validApp(appID) || previous.PID <= 1 || previous.PID == current.PID || current.PID <= 1 ||
		previous.observed.IsZero() || current.observed.Before(previous.observed) {
		return ""
	}
	raw, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "activity", "exit-info", appID)
	if err != nil {
		return ""
	}
	return matchedExitReason(raw, appID, previous, current)
}

// Several Android releases and vendors format this diagnostic differently.
// Only attribute a known OS reason to an exact main process/PID in this
// observation window. Never include raw descriptions or assume a crash.
func matchedExitReason(raw []byte, appID string, previous, current AppProcess) string {
	var found string
	for _, record := range strings.Split(string(raw), "ApplicationExitInfo #")[1:] {
		pid := exitPID.FindStringSubmatch(record)
		name := exitProcess.FindStringSubmatch(record)
		if len(pid) != 2 || len(name) != 2 || pid[1] != strconv.Itoa(previous.PID) || name[1] != appID {
			continue
		}
		ts := exitTimestamp.FindStringSubmatch(record)
		reason := exitReason.FindStringSubmatch(record)
		if len(ts) != 2 || len(reason) != 2 {
			continue
		}
		stamp, err := time.Parse("2006-01-02 15:04:05", ts[1])
		if err != nil || stamp.Before(previous.observed) || !stamp.Before(current.observed.Add(time.Second)) {
			continue
		}
		var label string
		switch reason[1] {
		case "3":
			label = "Android 系统记录因内存不足而终止"
		case "4", "5":
			label = "Android 系统确认应用崩溃"
		case "6":
			label = "Android 系统记录应用无响应（ANR）"
		case "10":
			label = "Android 系统记录为用户请求结束应用"
		default:
			return ""
		}
		if found != "" {
			return ""
		}
		found = label
	}
	return found
}
