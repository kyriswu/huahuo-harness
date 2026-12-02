package android

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestFrozenHelperEvidenceIsBoundToItsDevicePIDAndKernel(t *testing.T) {
	for _, tc := range []struct {
		name, cgroup, events, lastPID string
		swapDevice, denied, want      bool
	}{
		{"frozen uid inherited", "5:freezer:/\n0::/apps/uid_10337/pid_18697\n", "populated 1\nfrozen 1\n", "18697", false, false, true},
		{"normal", "0::/apps/uid_10337/pid_18697", "populated 1\nfrozen 0", "18697", false, false, false},
		{"root frozen not pid proof", "0::/", "frozen 1", "18697", false, false, false},
		{"sibling pid", "0::/apps/uid_10337/pid_813", "frozen 1", "18697", false, false, false},
		{"unsafe cgroup", "0::/apps/uid_10337/../pid_18697", "frozen 1", "18697", false, false, false},
		{"pid reused", "0::/apps/uid_10337/pid_18697", "frozen 1", "13000", false, false, false},
		{"different phone", "0::/apps/uid_10337/pid_18697", "frozen 1", "18697", true, false, false},
		{"permission denied", "0::/apps/uid_10337/pid_18697", "frozen 1", "18697", false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := fixture{serial: testSerial}
			ctx := context.Background()
			pidReads := 0
			d := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "-t 41 shell pidof " + serverPackage:
					pidReads++
					if pidReads == 1 {
						return []byte("18697"), nil
					}
					return []byte(tc.lastPID), nil
				case "-t 41 shell cat /proc/18697/cgroup":
					return []byte(tc.cgroup), nil
				case "-t 41 shell cat /sys/fs/cgroup/apps/uid_10337/pid_18697/cgroup.events":
					if tc.swapDevice {
						f.serial = "other-device"
					}
					if tc.denied {
						return nil, errors.New("permission denied")
					}
					return []byte(tc.events), nil
				}
				return f.run(ctx, limit, exe, args...)
			}})
			s, err := d.Bind(ctx, service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			got := s.frozenHelper(ctx)
			if (got == "18697") != tc.want {
				t.Fatalf("unexpected frozen pid %q", got)
			}
		})
	}
}

func TestRearmWakeOnlyAfterConfirmedRecoveryAndCapEachRun(t *testing.T) {
	s := &Session{driver: New(Options{}), hardwareHash: AndroidHardwareHash(testSerial)}
	owner := strings.Repeat("a", 64)
	pid, id := "18697", "original-session"
	s.rememberHelper(owner, pid, id)
	for attempt := 0; attempt < 3; attempt++ {
		if s.reserveHelperWake(owner, pid, id) == "" {
			t.Fatalf("episode %d was not eligible", attempt+1)
		}
		s.rememberHelper(owner, pid, "unrelated-session")
		s.rememberHelper(owner, pid, "unrelated-session")
		if s.reserveHelperWake(owner, pid, id) != "" {
			t.Fatal("repeated wake while still unverified")
		}
		// Only reached in production after the original session's HMAC,
		// hardware identity and configure response have been checked.
		s.rememberHelper(owner, pid, id)
	}
	if s.reserveHelperWake(owner, pid, id) != "" {
		t.Fatal("ignored per-case wake budget")
	}
	next := strings.Repeat("b", 64)
	s.rememberHelper(next, pid, "next-session")
	if s.reserveHelperWake(next, pid, "next-session") == "" {
		t.Fatal("next case inherited previous budget")
	}
}
