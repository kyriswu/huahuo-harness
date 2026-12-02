package runner

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

type versionPreparerFunc func(context.Context, protocol.Device, protocol.Job, bool, time.Time,
	func(context.Context, time.Time) error, func(string)) error

func (f versionPreparerFunc) PrepareVersionBuild(ctx context.Context, d protocol.Device, job protocol.Job, canInstall bool,
	deadline time.Time, before func(context.Context, time.Time) error, report func(string)) error {
	return f(ctx, d, job, canInstall, deadline, before, report)
}

type versionCloudFixture struct {
	Cloud
	renewals, beginnings int
	denyRenew, denyBegin bool
	events               []protocol.Event
}

type buildDriverFixture struct {
	Driver
	open func(bool) (Session, error)
}

func (d buildDriverFixture) Open(_ context.Context, _ protocol.Device, _ string, launch bool) (Session, error) {
	return d.open(launch)
}

func (c *versionCloudFixture) Renew(_ context.Context, _ protocol.Lease) (protocol.LeaseTiming, error) {
	c.renewals++
	if c.denyRenew {
		return protocol.LeaseTiming{}, errors.New("rejected lease")
	}
	return protocol.LeaseTiming{ServerTime: 1000, LeaseExpiresAt: 31000}, nil
}

func (c *versionCloudFixture) BeginCase(_ context.Context, _ protocol.Lease) (protocol.LeaseTiming, error) {
	c.beginnings++
	if c.denyBegin {
		return protocol.LeaseTiming{}, context.DeadlineExceeded
	}
	return protocol.LeaseTiming{ServerTime: 1000, LeaseExpiresAt: 31000}, nil
}

func (c *versionCloudFixture) Event(_ context.Context, _ protocol.Lease, event protocol.Event) error {
	c.events = append(c.events, event)
	return nil
}

func versionFixture() (Journal, protocol.Device) {
	j := journal(step("home", "assertVisible"))
	j.Assignment.BuildPhaseManaged = true
	j.Assignment.Job.VersionConfig = &protocol.Build{
		InstallMode: "android_oss", Delivery: "runner", FileHash: strings.Repeat("c", 64), ExpectedVersion: "1.2.3",
	}
	d := protocol.Device{ID: j.Assignment.DeviceID, HardwareHash: j.Assignment.HardwareHash, ConnectionID: j.Assignment.ConnectionID,
		Connection: "connected", Platform: protocol.Android}
	return j, d
}

func TestAndroidPhoneInstallAcceptsDurableWait(t *testing.T) {
	j, _ := versionFixture()
	j.Assignment.Job.VersionConfig.Delivery = "phone"
	j.Assignment.Job.VersionConfig.OSSURL = "https://builds.example.com/huahuo.apk"
	j.InstallStarted = true
	j.BuildInstallDeadline = time.Now().Add(time.Minute).UnixMilli()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Save(&j); err != nil {
		t.Fatalf("cannot save the phone confirmation checkpoint: %v", err)
	}
	j.Assignment.Job.BuildCheckOnly = true
	if err := store.Save(&j); err == nil {
		t.Fatal("a verify-only case cannot have opened the Android installation link")
	}
}

func TestOSSBuildPersistsMutationAndDoesNotReplayBeforeCloudBegin(t *testing.T) {
	ctx := context.Background()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	j, phone := versionFixture()
	api := &versionCloudFixture{}
	preparations, installs := 0, 0
	s := Service{Store: store, Cloud: api, Builds: buildFixture(protocol.Android, func(ctx context.Context, device protocol.Device, job protocol.Job,
		canInstall bool, _ time.Time, before func(context.Context, time.Time) error, report func(string)) error {
		preparations++
		if device.ConnectionID != phone.ConnectionID || job.VersionConfig.ExpectedVersion != "1.2.3" {
			t.Fatal("lost the exact bound device or assigned build")
		}
		if canInstall != (preparations == 1) {
			t.Fatalf("attempt %d install=%v", preparations, canInstall)
		}
		if !canInstall {
			return nil // The manifest and on-device hash were reverified by the adapter.
		}
		report("Collect and verify APK")
		if err := before(ctx, time.Time{}); err != nil {
			return err
		}
		loaded, err := store.Load()
		if err != nil || len(loaded) != 1 || !loaded[0].InstallStarted || api.renewals != 1 {
			t.Fatalf("device write lacked a fresh lease or durable intent: %v %v", loaded, err)
		}
		installs++
		return nil
	})}
	if err := s.prepareVersionBuild(ctx, &j, phone); err != nil {
		t.Fatal(err)
	}
	api.denyBegin = true
	if err := s.beginVersionBuildCase(ctx, &j); !errors.Is(err, ErrVersionBuildLease) || j.BuildExecutionStarted {
		t.Fatalf("began app execution without cloud approval: %+v %v", j, err)
	}
	loaded, err := store.Load()
	if err != nil || len(loaded) != 1 {
		t.Fatalf("cannot resume preparation: %v %v", loaded, err)
	}
	j = loaded[0]
	if err := s.prepareVersionBuild(ctx, &j, phone); err != nil {
		t.Fatal(err)
	}
	api.denyBegin = false
	if err := s.beginVersionBuildCase(ctx, &j); err != nil || installs != 1 || api.beginnings != 2 {
		t.Fatalf("reread/ack: %v, installs %d, starts %d", err, installs, api.beginnings)
	}
	loaded, err = store.Load()
	if err != nil || !loaded[0].BuildExecutionStarted {
		t.Fatalf("begin was not durable: %v %v", loaded, err)
	}
	if err := s.beginVersionBuildCase(ctx, &j); err != nil || api.beginnings != 2 {
		t.Fatalf("acknowledged begin replayed: %v, begins %d", err, api.beginnings)
	}
	if len(api.events) != 2 || api.events[0].Kind != "preparation" || api.events[0].Sequence != 1 || api.events[1].Sequence != 2 {
		t.Fatalf("lost or duplicated preparation events: %+v", api.events)
	}
}

func TestOSSVersionLeaseFailureAndUnsupportedModesHaveNoInstallIntent(t *testing.T) {
	ctx := context.Background()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	api := &versionCloudFixture{denyRenew: true}
	calls := 0
	s := Service{Store: store, Cloud: api, Builds: buildFixture(protocol.Android, func(ctx context.Context, _ protocol.Device, _ protocol.Job,
		_ bool, _ time.Time, before func(context.Context, time.Time) error, _ func(string)) error {
		calls++
		return before(ctx, time.Time{})
	})}
	j, phone := versionFixture()
	if err := s.prepareVersionBuild(ctx, &j, phone); !errors.Is(err, ErrVersionBuildLease) || j.InstallStarted || calls != 1 {
		t.Fatalf("lease denial claimed install intent: %v, calls=%d", err, calls)
	}
	api.denyRenew = false
	for _, settings := range []func(*Journal){
		func(j *Journal) { j.Assignment.Job.VersionConfig.Delivery = "unknown" },
		func(j *Journal) { j.Assignment.Job.VersionConfig.ClearData = true },
		func(j *Journal) { j.Assignment.Job.VersionConfig.InstallMode = "ios_testflight" },
		func(j *Journal) { j.Assignment.BuildPhaseManaged = false },
	} {
		j, phone = versionFixture()
		settings(&j)
		if err := s.prepareVersionBuild(ctx, &j, phone); !errors.Is(err, ErrVersionBuildUnsupported) || calls != 1 {
			t.Fatalf("unsupported build reached adapter: %v, calls %d", err, calls)
		}
	}
	j, phone = versionFixture()
	j.Assignment.Job.BuildCheckOnly = true
	if err := s.prepareVersionBuild(ctx, &j, phone); !errors.Is(err, ErrVersionBuildUnsupported) || j.InstallStarted || api.renewals != 1 {
		t.Fatalf("verify-only could authorize install: %v, renewals %d", err, api.renewals)
	}
}

func TestOSSRunWaitsForCloudBeginBeforeLaunchingAfterPreparationReconnect(t *testing.T) {
	ctx := context.Background()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	j, phone := versionFixture()
	api := &versionCloudFixture{denyBegin: true}
	launches := 0
	app := buildDriverFixture{open: func(launch bool) (Session, error) {
		launches++
		saved, err := store.Load()
		if !launch || err != nil || len(saved) != 1 || !saved[0].BuildExecutionStarted {
			t.Fatalf("app opened before durable Cloud begin: launch=%v checkpoint=%+v error=%v", launch, saved, err)
		}
		return &simulatedSession{state: map[string]string{"home": "Home"}}, nil
	}}
	s := Service{
		Store: store, Cloud: api, AppIDs: map[string]string{protocol.Android: fixtureApp},
		Drivers: map[string]Driver{protocol.Android: app},
		Builds: buildFixture(protocol.Android, func(context.Context, protocol.Device, protocol.Job, bool, time.Time,
			func(context.Context, time.Time) error, func(string)) error {
			return nil // The requested APK is already present.
		}),
	}
	timing := protocol.LeaseTiming{ServerTime: 1_000, LeaseExpiresAt: 31_000}
	j, err = s.runAssignment(ctx, j, phone, timing, false)
	if err != nil || j.Result != nil || launches != 0 {
		t.Fatalf("lost begin unexpectedly launched app: result=%+v launches=%d error=%v", j.Result, launches, err)
	}
	api.denyBegin = false
	j, err = s.runAssignment(ctx, j, phone, timing, true)
	if err != nil || j.Result == nil || j.Result.Verdict != "passed" || launches != 1 {
		t.Fatalf("resume did not run after cloud begin: result=%+v launches=%d error=%v", j.Result, launches, err)
	}
}

func buildFixture(platform string, prepare versionPreparerFunc) map[string]VersionBuildPreparer {
	return map[string]VersionBuildPreparer{platform: prepare}
}

func testFlightFixture() (Journal, protocol.Device) {
	j, d := versionFixture()
	j.Assignment.Job.Platform = protocol.IOS
	j.Assignment.Job.VersionConfig = &protocol.Build{
		InstallMode: "ios_testflight", TestFlightURL: "https://testflight.apple.com/join/MockBuild",
		ExpectedVersion: "1.2.3", ExpectedBuild: "42",
	}
	d.Platform, d.Readiness, d.SupportsBuildInstall = protocol.IOS, "ready", true
	return j, d
}

func TestInstallConfirmationResumesOriginalWaitAndRevalidatesBeforeCase(t *testing.T) {
	t.Run("iOS", func(t *testing.T) {
		j, phone := testFlightFixture()
		checkInstallConfirmationResumes(t, j, phone)
	})
	t.Run("Android", func(t *testing.T) {
		j, phone := versionFixture()
		j.Assignment.Job.VersionConfig.Delivery = "phone"
		checkInstallConfirmationResumes(t, j, phone)
	})
}

func checkInstallConfirmationResumes(t *testing.T, j Journal, phone protocol.Device) {
	t.Helper()
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	api := &versionCloudFixture{}
	original := time.Now().Truncate(time.Millisecond).Add(time.Minute)
	preparations, opens, launches := 0, 0, 0
	app := buildDriverFixture{open: func(launch bool) (Session, error) {
		launches++
		saved, err := store.Load()
		if !launch || err != nil || len(saved) != 1 || !saved[0].BuildExecutionStarted || !saved[0].BuildPreparationVerified ||
			saved[0].BuildInstallDeadline != original.UnixMilli() {
			t.Fatalf("AUT started before durable preparation and begin-case: launch=%v saved=%+v err=%v", launch, saved, err)
		}
		return &simulatedSession{state: map[string]string{"home": "Home"}}, nil
	}}
	s := Service{
		Store: store, Cloud: api, AppIDs: map[string]string{phone.Platform: fixtureApp},
		Drivers: map[string]Driver{phone.Platform: app},
		Builds: buildFixture(phone.Platform, func(ctx context.Context, device protocol.Device, job protocol.Job, open bool,
			deadline time.Time, before func(context.Context, time.Time) error, _ func(string)) error {
			preparations++
			if device != phone || !reflect.DeepEqual(job.VersionConfig, j.Assignment.Job.VersionConfig) {
				t.Fatal("lost the exact selected device or requested build")
			}
			switch preparations {
			case 1:
				if !open || !deadline.IsZero() || api.beginnings != 0 {
					t.Fatal("the first preparation did not begin in a clean state")
				}
				if err := before(ctx, original); err != nil {
					return err
				}
				saved, err := store.Load()
				if err != nil || len(saved) != 1 || !saved[0].InstallStarted ||
					saved[0].BuildInstallDeadline != original.UnixMilli() || api.renewals != 1 {
					t.Fatalf("invite sent without persisted deadline and renewed lease: %+v %v", saved, err)
				}
				opens++
				return ErrVersionBuildLease
			case 2:
				if open || !deadline.Equal(original) {
					t.Fatalf("the recovered wait replayed or changed: open=%t deadline=%v", open, deadline)
				}
			case 3:
				if open || !deadline.IsZero() {
					t.Fatalf("after confirmation only exact version verification is allowed: open=%t deadline=%v", open, deadline)
				}
			default:
				t.Fatal("unexpected extra preparation")
			}
			return nil
		}),
	}
	ctx := context.Background()
	timing := protocol.LeaseTiming{ServerTime: 1_000, LeaseExpiresAt: 31_000}
	j, err = s.runAssignment(ctx, j, phone, timing, false)
	if err != nil || j.Result != nil || launches != 0 {
		t.Fatalf("disconnected preparation performed AUT work: result=%+v launches=%d err=%v", j.Result, launches, err)
	}
	saved, err := store.Load()
	if err != nil || len(saved) != 1 {
		t.Fatalf("cannot resume persisted wait: %+v %v", saved, err)
	}
	api.denyBegin = true
	j, err = s.runAssignment(ctx, saved[0], phone, timing, true)
	if err != nil || j.Result != nil || !j.BuildPreparationVerified || launches != 0 {
		t.Fatalf("lost begin must keep verification without launching: %+v, launches=%d, err=%v", j, launches, err)
	}
	api.denyBegin = false
	j, err = s.runAssignment(ctx, j, phone, timing, true)
	if err != nil || j.Result == nil || j.Result.Verdict != "passed" || launches != 1 || opens != 1 || api.beginnings != 2 {
		t.Fatalf("recovered run: result=%+v opens=%d launches=%d begins=%d error=%v", j.Result, opens, launches, api.beginnings, err)
	}
}

func TestTestFlightConfirmationTimeoutIsBlockedWithoutBusinessReview(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	j, phone := testFlightFixture()
	api := &versionCloudFixture{}
	s := Service{
		Store: store, Cloud: api, AppIDs: map[string]string{protocol.IOS: fixtureApp},
		Drivers: map[string]Driver{protocol.IOS: buildDriverFixture{open: func(bool) (Session, error) {
			t.Fatal("AUT opened after unconfirmed TestFlight installation")
			return nil, nil
		}}},
		Builds: buildFixture(protocol.IOS, func(ctx context.Context, _ protocol.Device, _ protocol.Job, _ bool,
			_ time.Time, before func(context.Context, time.Time) error, _ func(string)) error {
			if err := before(ctx, time.Now().Add(time.Minute)); err != nil {
				return err
			}
			return ErrInstallConfirmationTimeout
		}),
	}
	j, err = s.runAssignment(context.Background(), j, phone, protocol.LeaseTiming{ServerTime: 1_000, LeaseExpiresAt: 31_000}, false)
	if err != nil || j.Result == nil || j.Result.Verdict != "blocked" || j.Result.PreparationIssue != "install-confirmation-timeout" ||
		!j.InstallStarted || j.BuildPreparationVerified || api.beginnings != 0 {
		t.Fatalf("timeout should stop before case execution without review: %+v err=%v", j, err)
	}
}

type testFlightProbeFixture struct {
	buildDriverFixture
	probe func() error
}

func (d testFlightProbeFixture) Probe(context.Context, protocol.Device) error {
	return d.probe()
}

func TestTestFlightRechecksBuildAfterPreparingUnverifiedDevice(t *testing.T) {
	store, err := NewJournalStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	j, phone := testFlightFixture()
	phone.Readiness = "unverified"
	api := &versionCloudFixture{}
	var stages []string
	driver := testFlightProbeFixture{
		buildDriverFixture: buildDriverFixture{open: func(bool) (Session, error) {
			t.Fatal("AUT opened after the verified build changed")
			return nil, nil
		}},
		probe: func() error {
			stages = append(stages, "probe")
			return nil
		},
	}
	changed := errors.New("installed TestFlight build changed during automation preparation")
	s := Service{
		Store: store, Cloud: api, AppIDs: map[string]string{protocol.IOS: fixtureApp}, Drivers: map[string]Driver{protocol.IOS: driver},
		Builds: buildFixture(protocol.IOS, func(_ context.Context, _ protocol.Device, _ protocol.Job, open bool,
			deadline time.Time, _ func(context.Context, time.Time) error, _ func(string)) error {
			if len(stages) == 0 {
				stages = append(stages, "installed")
				return nil
			}
			if open || !deadline.IsZero() {
				t.Fatal("automation preparation re-enabled the TestFlight invite")
			}
			stages = append(stages, "recheck")
			return changed
		}),
	}
	j, err = s.runAssignment(context.Background(), j, phone, protocol.LeaseTiming{ServerTime: 1_000, LeaseExpiresAt: 31_000}, false)
	if err != nil || j.Result == nil || j.Result.Verdict != "blocked" || j.Result.Message != changed.Error() ||
		api.beginnings != 0 || !reflect.DeepEqual(stages, []string{"installed", "probe", "recheck"}) {
		t.Fatalf("execution must wait for the final version check: %+v stages=%v err=%v", j, stages, err)
	}
}

type versionClaimFixture struct {
	Cloud
	got protocol.Claim
}

func (c *versionClaimFixture) Claim(_ context.Context, claim protocol.Claim) (protocol.ClaimReply, error) {
	c.got = claim
	return protocol.ClaimReply{}, nil
}

func TestTestFlightClaimIsIndependentOfAPKsAndFiltersVerifiedIOSHardware(t *testing.T) {
	api := &versionClaimFixture{}
	_, iphone := testFlightFixture()
	iphone.Readiness = "unverified"
	_, android := versionFixture()
	android.ID, android.HardwareHash, android.SupportsBuildInstall = strings.Repeat("b", 64), strings.Repeat("b", 64), true
	offline := iphone
	offline.ID, offline.HardwareHash, offline.Connection = strings.Repeat("e", 64), strings.Repeat("e", 64), "offline"
	inventory := map[string]protocol.Device{iphone.ID: iphone, android.ID: android, offline.ID: offline}
	s := Service{Cloud: api, AppIDs: map[string]string{protocol.IOS: fixtureApp}, Builds: buildFixture(protocol.IOS, nil)}
	s.claim(context.Background(), inventory, nil)
	if api.got.SupportsTestFlight || len(api.got.BuildHardwareHashes) != 0 {
		t.Fatalf("claim without a registered iOS driver: %+v", api.got)
	}
	s.Drivers = map[string]Driver{protocol.IOS: buildDriverFixture{}}
	s.claim(context.Background(), inventory, nil)
	if !api.got.SupportsTestFlight || api.got.SupportsBuildPhase || api.got.BuildScope != "installed" ||
		!reflect.DeepEqual(api.got.BuildHardwareHashes, []string{iphone.ID}) || len(api.got.HardwareHashes) != 0 {
		t.Fatalf("TestFlight must be independent and limited to present verified iOS devices: %+v", api.got)
	}
}

type resetFixture struct {
	VersionBuildPreparer
	writes int
	fail   bool
}

func (r *resetFixture) ClearVerifiedData(ctx context.Context, _ protocol.Device, _ protocol.Job, gate func(context.Context) error) error {
	if err := gate(ctx); err != nil {
		return err
	}
	r.writes++
	if r.fail {
		return errors.New("device disconnected after write")
	}
	return nil
}
func TestResetOnlyOnceAcrossJournalReload(t *testing.T) {
	for _, fail := range []bool{false, true} {
		ctx := context.Background()
		j, d := versionFixture()
		j.Assignment.Job.VersionConfig.ClearData = true
		db, err := NewJournalStore(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		prep := buildFixture(protocol.Android, func(context.Context, protocol.Device, protocol.Job, bool, time.Time, func(context.Context, time.Time) error, func(string)) error {
			return nil
		})
		reset := &resetFixture{VersionBuildPreparer: prep[protocol.Android], fail: fail}
		s := Service{Cloud: &versionCloudFixture{}, Store: db, Builds: map[string]VersionBuildPreparer{protocol.Android: reset}}
		err = s.prepareVersionBuild(ctx, &j, d)
		if fail != errors.Is(err, errDataClearUncertain) || reset.writes != 1 {
			t.Fatal(err, reset.writes)
		}
		saved, err := db.Load()
		if err != nil || len(saved) != 1 {
			t.Fatal(err)
		}
		j = saved[0]
		err = s.prepareVersionBuild(ctx, &j, d)
		if fail != errors.Is(err, errDataClearUncertain) || reset.writes != 1 {
			t.Fatal("replayed reset", err, reset.writes)
		}
		j.Assignment.Job.BuildCheckOnly = true
		j.DataClear = ""
		if err := s.prepareVersionBuild(ctx, &j, d); err != nil || reset.writes != 1 {
			t.Fatal("later case reset", err)
		}
	}
}

func TestInstallationMenuWaitsOnTheAssignedPhoneBeforeOpeningApp(t *testing.T) {
	for _, platform := range []string{protocol.Android, protocol.IOS} {
		t.Run(platform, func(t *testing.T) {
			j, phone := testFlightFixture()
			phone.Name = "iPhone 11"
			prompt, kind := protocol.InstallTestFlight, "testflight"
			if platform == protocol.Android {
				j, phone = versionFixture()
				phone.Name = "Redmi"
				j.Assignment.Job.VersionConfig.Delivery = "phone"
				prompt, kind = protocol.InstallAndroidDownload, "android-download"
			}
			store, err := NewJournalStore(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			var view MenuStatus
			store.Menu = NewMenuMonitor(func(got MenuStatus) { view = got })
			store.Menu.inventory([]protocol.Device{phone}, nil, nil)
			api := &versionCloudFixture{}
			opened := 0
			driver := buildDriverFixture{open: func(launch bool) (Session, error) {
				opened++
				if !launch || view.Mode == "human" {
					t.Fatalf("app launched before the installation prompt cleared: %+v", view)
				}
				return &simulatedSession{state: map[string]string{"home": "Home"}}, nil
			}}
			s := Service{Store: store, Cloud: api, AppIDs: map[string]string{platform: fixtureApp},
				Drivers: map[string]Driver{platform: driver},
				Builds: buildFixture(platform, func(ctx context.Context, _ protocol.Device, _ protocol.Job, _ bool,
					_ time.Time, before func(context.Context, time.Time) error, report func(string)) error {
					deadline := time.Now().Add(time.Minute)
					if err := before(ctx, deadline); err != nil {
						return err
					}
					report(prompt)
					if view.Mode != "human" || view.Title != "等待安装确认" || len(view.Rows) != 1 ||
						view.Rows[0].Name != phone.Name || view.Rows[0].Instruction != prompt || opened != 0 {
						t.Fatalf("installation was not an actionable menu state: %+v", view)
					}
					saved, err := store.Load()
					if err != nil || len(saved) != 1 || saved[0].Events[0].InstallPrompt != kind {
						t.Fatalf("installation prompt was not persisted: %+v, %v", saved, err)
					}
					return nil // The active installation path has just verified the exact build.
				})}
			observed, err := s.runAssignment(context.Background(), j, phone, protocol.LeaseTiming{ServerTime: 1_000, LeaseExpiresAt: 31_000}, false)
			if err != nil || observed.Result == nil || observed.Result.Verdict != "passed" || opened != 1 || len(api.events) == 0 || api.events[0].InstallPrompt != kind {
				t.Fatalf("verified build did not resume once: result=%+v opened=%d events=%+v err=%v", observed.Result, opened, api.events, err)
			}
		})
	}
}

func TestExpiredInstallWaitOnAnOfflinePhoneClosesBeforeExecution(t *testing.T) {
	j, _ := testFlightFixture()
	j.InstallStarted = true
	j.BuildInstallDeadline = time.Now().Add(-time.Second).UnixMilli()
	result := expiredInstallConfirmation(&j)
	if result == nil || result.Verdict != "blocked" || result.PreparationIssue != "install-confirmation-timeout" {
		t.Fatalf("offline install did not settle as a bounded wait: %+v", result)
	}
	j.BuildPreparationVerified = true
	if result := expiredInstallConfirmation(&j); result != nil {
		t.Fatalf("verified build must be allowed to continue: %+v", result)
	}
}
