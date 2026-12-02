package android

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
)

func TestOnlyFocusKnownLiveTaskFromTheActualLauncherWindow(t *testing.T) {
	const launcher = "com.android.launcher/.Home"
	for _, name := range []string{"normal", "system-overlay", "foreign-front", "process-ended", "mixed-task", "password-lock", "reserve-declined"} {
		t.Run(name, func(t *testing.T) {
			f := fixture{serial: testSerial}
			front, focus := appID+"/.MainActivity", appID+"/.MainActivity"
			var mu sync.Mutex
			reservations, writes := 0, 0
			d := New(Options{ADBPath: "adb-fixture", NodeID: "mac", Run: func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				mu.Lock()
				defer mu.Unlock()
				cmd := strings.Join(args, " ")
				switch {
				case strings.HasSuffix(cmd, "shell dumpsys activity activities"):
					top := "t42"
					if front != appID+"/.MainActivity" {
						top = "t55"
					}
					data := "  topResumedActivity=ActivityRecord{e3 u0 " + front + " " + top + "}\n    ActivityRecord{ff u0 " + appID + "/.MainActivity t42}\n"
					if name == "mixed-task" {
						data += "  ActivityRecord{dd u0 com.external.payment/.Confirm t42}\n"
					}
					return []byte(data), nil
				case strings.HasSuffix(cmd, "shell dumpsys window windows"):
					return []byte("  mCurrentFocus=Window{e2 u0 " + focus + "}\n"), nil
				case strings.Contains(cmd, "resolve-activity"):
					return []byte(launcher + "\n"), nil
				case strings.Contains(cmd, "pidof "+appID):
					if name == "process-ended" && front != appID+"/.MainActivity" {
						return []byte("2026-01-01T00:00:01 9981"), nil
					}
					return []byte("2026-01-01T00:00:00 9980"), nil
				case strings.Contains(cmd, "dumpsys power"):
					return []byte("Display Power: state=ON\n"), nil
				case strings.Contains(cmd, "dumpsys window policy"):
					return []byte(fmt.Sprintf("  KeyguardServiceDelegate\n    showing=%t\n", name == "password-lock")), nil
				case strings.Contains(cmd, "dumpsys trust"):
					return []byte("User \"Owner\" (current): trustState=TRUSTED, deviceLocked=0\n"), nil
				case strings.Contains(cmd, " shell am "):
					if cmd != "-t 41 shell am task focus 42" || reservations != 1 {
						t.Errorf("unexpected Android write %s after %d reserves", cmd, reservations)
					}
					writes++
					return nil, nil
				}
				return f.run(ctx, limit, exe, args...)
			}})
			s, err := d.Bind(t.Context(), service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			origin := s.HandoffOrigin(t.Context(), appID)
			if origin.pid != 9980 || origin.task.task != "42" {
				t.Fatal(origin)
			}
			front, focus = launcher, launcher
			if name == "system-overlay" {
				focus = "com.android.permissioncontroller/.Dialog"
			}
			if name == "foreign-front" {
				front, focus = "com.photo.gallery/.Images", "com.photo.gallery/.Images"
			}
			ok, _ := s.RestoreHandoffTask(t.Context(), origin, func() error {
				reservations++
				if name == "reserve-declined" {
					return context.Canceled
				}
				return nil
			})
			expected := name == "normal"
			if ok != expected || (writes == 1) != expected || reservations > 1 {
				t.Fatal(name, ok, writes, reservations)
			}
		})
	}
}
