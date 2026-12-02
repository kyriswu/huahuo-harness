package android

import (
	"strings"
	"testing"
	"time"
)

func TestExitReasonRequiresExactProcessPIDAndDeviceTimeWindow(t *testing.T) {
	at := time.Date(2026, 11, 29, 13, 18, 0, 0, time.UTC)
	prev := AppProcess{PID: 123, observed: at}
	now := AppProcess{PID: 456, observed: at.Add(4 * time.Second)}
	crash := "ApplicationExitInfo #0:\n timestamp=2026-11-29 13:18:03.456 pid=123 realUid=10456 packageUid=10456 definingUid=10456 user=0 process=com.example.flow reason=4 (APP CRASH)"
	for _, c := range []struct{ name, text, want string }{
		{"matching crash", crash, "Android 系统确认应用崩溃"},
		{"old PID reuse", strings.Replace(crash, "13:18:03", "13:17:59", 1), ""},
		{"wrong package", strings.Replace(crash, "example.flow", "example.flow:sync", 1), ""},
		{"wrong PID", strings.Replace(crash, "pid=123", "pid=124", 1), ""},
		{"multiple", crash + "\n" + crash, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := matchedExitReason([]byte(c.text), "com.example.flow", prev, now); got != c.want {
				t.Fatal(got)
			}
		})
	}
}
