package ios

import (
	"context"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

const fixtureTestFlightInvite = "https://testflight.apple.com/join/FixtureQA1"

const fixtureTestFlightBuild = `{"info":{"outcome":"success"},"result":{"apps":[{"bundleIdentifier":"com.example.harness","version":"1.2.3","bundleVersion":"42"}]}}`

func fixtureTestFlightOptions() TestFlightOptions {
	return TestFlightOptions{
		AppID: fixtureApp, InviteURL: fixtureTestFlightInvite, ExpectedVersion: "1.2.3", ExpectedBuild: "42",
		CanOpen: true, Timeout: 10 * time.Second,
	}
}

func fixtureBuildRead(t *testing.T, name string, args []string, output string) error {
	t.Helper()
	want := []string{"devicectl", "device", "info", "apps", "--device", fixtureUDID, "--include-all-apps", "--bundle-id", fixtureApp,
		"--quiet", "--timeout", "8", "--json-output"}
	if name != "xcrun" || len(args) != len(want)+1 || !reflect.DeepEqual(args[:len(want)], want) {
		t.Fatalf("unexpected app inventory command: %s %v", name, args)
	}
	return os.WriteFile(args[len(want)], []byte(output), 0600)
}

func TestTestFlightKeepsInstalledExactBuildAndChecksBothNumbers(t *testing.T) {
	for _, tt := range []struct {
		name, output string
		wantError    bool
	}{
		{"exact match", fixtureTestFlightBuild, false},
		{"wrong marketing version", strings.Replace(fixtureTestFlightBuild, "1.2.3", "1.2.4", 1), true},
		{"wrong build number", strings.Replace(fixtureTestFlightBuild, `"42"`, `"41"`, 1), true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			opts := fixtureTestFlightOptions()
			opts.CanOpen = !tt.wantError
			opts.BeforeOpen = func(context.Context, time.Time) error { t.Fatal("unexpected open checkpoint"); return nil }
			opts.Report = func(string) { t.Fatal("unexpected wait progress") }
			reads := 0
			run := func(_ context.Context, name string, args ...string) error {
				reads++
				return fixtureBuildRead(t, name, args, tt.output)
			}
			err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, run, time.Millisecond)
			if (err != nil) != tt.wantError || reads != 1 {
				t.Fatalf("unexpected build check: reads=%d err=%v", reads, err)
			}
		})
	}
}

func TestTestFlightCheckpointsBeforeOneNativeOpenAndToleratesTransientDisconnect(t *testing.T) {
	var deadline time.Time
	var reports []string
	reads, opens := 0, 0
	opts := fixtureTestFlightOptions()
	opts.BeforeOpen = func(ctx context.Context, value time.Time) error {
		if opens != 0 || reads != 1 || !deadline.IsZero() || !value.After(time.Now()) {
			t.Fatal("the one-time deadline must be saved after inventory and before open")
		}
		if got, _ := ctx.Deadline(); !got.Equal(value) {
			t.Fatalf("native open is not bounded by the persisted deadline: %v vs %v", got, value)
		}
		deadline = value
		return nil
	}
	opts.Report = func(detail string) { reports = append(reports, detail) }
	wantOpen := []string{"devicectl", "device", "process", "openURL", "--device", fixtureUDID, fixtureTestFlightInvite, "--quiet", "--timeout", "8"}
	run := func(ctx context.Context, name string, args ...string) error {
		if len(args) > 3 && args[3] == "openURL" {
			if name != "xcrun" || !reflect.DeepEqual(args, wantOpen) || deadline.IsZero() || ctx.Err() != nil {
				t.Fatalf("unexpected device open before checkpoint: %s %v", name, args)
			}
			opens++
			return errors.New("ambiguous CoreDevice status " + fixtureTestFlightInvite)
		}
		reads++
		switch reads {
		case 1, 3:
			return fixtureBuildRead(t, name, args, strings.Replace(fixtureTestFlightBuild, `"42"`, `"41"`, 1))
		case 2:
			failure := `{"error":{"domain":"com.apple.dt.CoreDeviceError","code":4016,"userInfo":{
			"CurrentlyAssertableStates":{"array":[]},"RequestedDeviceStates":{"array":[{"string":"` + coreDeviceConnectivity + `"}]}}}}`
			if err := fixtureBuildRead(t, name, args, failure); err != nil {
				return err
			}
			return errors.New("exit status 1")
		default:
			return fixtureBuildRead(t, name, args, fixtureTestFlightBuild)
		}
	}
	if err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, run, time.Millisecond); err != nil || opens != 1 || reads != 4 {
		t.Fatalf("unexpected preparation result: opens=%d reads=%d err=%v", opens, reads, err)
	}
	joined := strings.Join(reports, "\n")
	if !strings.Contains(joined, "在 iPhone") || !strings.Contains(joined, "已核对") || strings.Contains(joined, fixtureTestFlightInvite) {
		t.Fatalf("unexpected installation progress: %v", reports)
	}
}

func TestTestFlightRecoveryUsesTheOriginalDeadlineAndDoesNotReplay(t *testing.T) {
	var deadline time.Time
	opts := fixtureTestFlightOptions()
	opts.BeforeOpen = func(_ context.Context, value time.Time) error { deadline = value; return nil }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	opened := 0
	run := func(_ context.Context, name string, args ...string) error {
		if len(args) > 3 && args[3] == "openURL" {
			opened++
			cancel()
			return ctx.Err()
		}
		return fixtureBuildRead(t, name, args, strings.Replace(fixtureTestFlightBuild, `"42"`, `"41"`, 1))
	}
	if err := ensureTestFlightBuild(ctx, fixtureDevice(), opts, run, time.Millisecond); !errors.Is(err, context.Canceled) || opened != 1 || deadline.IsZero() {
		t.Fatalf("the first wait did not persist before the lost response: open=%d deadline=%v error=%v", opened, deadline, err)
	}
	opts.WaitDeadline = deadline
	opts.BeforeOpen = func(context.Context, time.Time) error {
		t.Fatal("a recovered wait cannot reopen TestFlight")
		return nil
	}
	run = func(ctx context.Context, name string, args ...string) error {
		if got, _ := ctx.Deadline(); !got.Equal(deadline) {
			t.Fatalf("the resumed wait did not keep the original deadline: %v vs %v", got, deadline)
		}
		return fixtureBuildRead(t, name, args, fixtureTestFlightBuild)
	}
	if err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, run, time.Millisecond); err != nil {
		t.Fatal(err)
	}
	opts.WaitDeadline = time.Now().Add(-time.Second)
	if err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, nil, time.Millisecond); !errors.Is(err, ErrTestFlightConfirmationTimeout) {
		t.Fatalf("expired wait did not report an installation confirmation timeout: %v", err)
	}
}

func TestTestFlightDoesNotOpenWithoutAuthorizationOrWithUnsafeURLs(t *testing.T) {
	for _, invite := range []string{
		"http://testflight.apple.com/join/FixtureQA1", "https://testflight.apple.com:443/join/FixtureQA1",
		"https://testflight.apple.com.example/join/FixtureQA1", "https://teſtflight.apple.com/join/FixtureQA1",
		"https://user@testflight.apple.com/join/FixtureQA1", "https://testflight.apple.com/join/FixtureQA1?extra=1",
		"https://testflight.apple.com/join/FixtureQA1#extra", fixtureTestFlightInvite + "\n",
	} {
		if err := openTestFlight(context.Background(), fixtureDevice(), invite, nil); err == nil {
			t.Fatalf("invalid destination was accepted: %q", invite)
		}
	}
	opts := fixtureTestFlightOptions()
	unauthorized := errors.New("lease not renewed")
	opts.BeforeOpen = func(context.Context, time.Time) error { return unauthorized }
	run := func(_ context.Context, name string, args ...string) error {
		return fixtureBuildRead(t, name, args, strings.Replace(fixtureTestFlightBuild, `"42"`, `"41"`, 1))
	}
	if err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, run, time.Millisecond); !errors.Is(err, unauthorized) {
		t.Fatalf("unexpected authorization failure: %v", err)
	}
}

func TestTestFlightWaitDoesNotRetryALockedOrUntrustedDevice(t *testing.T) {
	opts := fixtureTestFlightOptions()
	opts.WaitDeadline = time.Now().Add(500 * time.Millisecond)
	reads := 0
	run := func(_ context.Context, _ string, _ ...string) error {
		reads++
		return errors.New("Device is disconnected because iPhone is locked")
	}
	if err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, run, time.Millisecond); !errors.Is(err, errBuildInventory) || reads != 1 {
		t.Fatalf("locked device was treated as a temporary failure: reads=%d err=%v", reads, err)
	}
}

func TestTestFlightWaitStopsAtPersistedDeadlineWithWrongBuild(t *testing.T) {
	opts := fixtureTestFlightOptions()
	opts.WaitDeadline = time.Now().Add(100 * time.Millisecond)
	reads := 0
	run := func(_ context.Context, name string, args ...string) error {
		reads++
		return fixtureBuildRead(t, name, args, strings.Replace(fixtureTestFlightBuild, `"42"`, `"41"`, 1))
	}
	if err := ensureTestFlightBuild(context.Background(), fixtureDevice(), opts, run, 5*time.Millisecond); !errors.Is(err, ErrTestFlightConfirmationTimeout) || reads == 0 {
		t.Fatalf("waiting without an exact build should expire: reads=%d err=%v", reads, err)
	}
}
