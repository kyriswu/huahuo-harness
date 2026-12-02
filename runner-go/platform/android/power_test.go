package android

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestPowerParsesScreenAndKeyguardSeparately(t *testing.T) {
	got := readPower("Display Power: state=OFF\n",
		"User \"Owner\" (current): trustState=TRUSTED, deviceLocked=0",
		"  KeyguardServiceDelegate\n    showing=true\n    secure=false\n")
	if got.Display != "off" || got.Lock != "locked" {
		t.Fatalf("unexpected power state %+v", got)
	}
	got = readPower("mWakefulness=Awake\n", "", "")
	if got.Display != "unknown" || got.Lock != "unknown" {
		t.Fatalf("unreliable signal became a known value %+v", got)
	}
	got = readPower("mScreenState=ON\n", "", "  KeyguardServiceDelegate\n    showing=false\n")
	if got.Display != "on" || got.Lock != "unlocked" {
		t.Fatalf("unexpected power state %+v", got)
	}
}

func TestScreenTimeoutOnlyRestoresOwnedValueForPinnedUser(t *testing.T) {
	ctx := context.Background()
	current, user := "null", "10"
	deny := false
	var writes []string
	f := fixture{serial: testSerial}
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if len(args) > 2 && args[0] == "-t" && args[1] == "41" {
			command := strings.Join(args[2:], " ")
			switch command {
			case "shell am get-current-user":
				return []byte(user + "\n"), nil
			case "shell settings --user 10 get system screen_off_timeout":
				return []byte(current + "\n"), nil
			case "shell settings --user 10 put system screen_off_timeout 3600000":
				writes = append(writes, "apply")
				if !deny {
					current = "3600000"
				}
				return nil, nil
			case "shell settings --user 10 delete system screen_off_timeout":
				writes = append(writes, "restore")
				if !deny {
					current = "null"
				}
				return nil, nil
			}
		}
		return f.run(ctx, limit, binary, args...)
	}})
	s, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	change, err := s.PrepareAwake(ctx)
	if err != nil || change == nil || change.Original != nil || change.UserID != "10" {
		t.Fatalf("unexpected journal %+v %v", change, err)
	}
	user = "0"
	if changed, err := s.ApplyAwake(ctx, *change); changed || err != nil || len(writes) != 0 {
		t.Fatalf("wrong foreground user applied setting: %t %v", changed, err)
	}
	user = "10"
	deny = true
	if changed, err := s.ApplyAwake(ctx, *change); changed || err != nil {
		t.Fatalf("claimed denied setting applied: %t %v", changed, err)
	}
	deny = false
	if changed, err := s.ApplyAwake(ctx, *change); !changed || err != nil {
		t.Fatalf("failed setting: %t %v", changed, err)
	}
	user = "0"
	if done, err := s.RestoreAwake(ctx, *change); !done || err != nil || current != "null" {
		t.Fatalf("failed cleanup: %t %v", done, err)
	}
	current = "50000"
	if done, err := s.RestoreAwake(ctx, *change); !done || err != nil || current != "50000" {
		t.Fatalf("overwrote a changed setting: %t %v", done, err)
	}
	if !slices.Equal(writes, []string{"apply", "apply", "restore"}) {
		t.Fatalf("got writes %v", writes)
	}
	change.UserID = "0; unexpected"
	if done, err := s.RestoreAwake(ctx, *change); done || !errors.Is(err, ErrPowerSetting) {
		t.Fatalf("accepted an invalid restore: %t %v", done, err)
	}
}
