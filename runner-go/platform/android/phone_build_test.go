package android

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

const phoneBuildURL = "https://approved.example/download.apk?signature=FIXTURE_CAPABILITY"

type phoneBuildFixture struct {
	base          fixture
	hash, version string
	locked        bool
	opens         int
	onOpen        func() error
}

func newPhoneBuildSession(t *testing.T, remote *phoneBuildFixture) *Session {
	t.Helper()
	remote.base.serial = testSerial
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if len(args) > 2 && args[0] == "-t" && args[1] == "41" {
			command := strings.Join(args[2:], " ")
			switch command {
			case "shell pm list packages " + appID:
				if remote.version != "" {
					return []byte("package:" + appID + "\n"), nil
				}
				return nil, nil
			case "shell dumpsys package " + appID:
				return []byte("versionName=" + remote.version + "\n"), nil
			case "shell pm path " + appID:
				return []byte("package:/data/app/fixture/base.apk\n"), nil
			case "shell sha256sum /data/app/fixture/base.apk":
				return []byte(remote.hash + "  /data/app/fixture/base.apk\n"), nil
			case "shell dumpsys power":
				return []byte("Display Power: state=ON\n"), nil
			case "shell dumpsys trust":
				return nil, nil
			case "shell dumpsys window policy":
				if remote.locked {
					return []byte("KeyguardServiceDelegate:\n  showing=true\n"), nil
				}
				return []byte("KeyguardServiceDelegate:\n  showing=false\n"), nil
			case "shell am start -W -a android.intent.action.VIEW -d '" + phoneBuildURL + "'":
				remote.opens++
				if remote.onOpen != nil {
					if err := remote.onOpen(); err != nil {
						return nil, err
					}
				}
				return []byte("Status: ok\n"), nil
			}
		}
		if len(args) > 2 && (args[2] == "install" || strings.Contains(strings.Join(args, " "), "shell input") ||
			strings.Contains(strings.Join(args, " "), "pm clear")) {
			t.Fatal("manual delivery attempted an unauthorized phone mutation")
		}
		return remote.base.run(ctx, limit, binary, args...)
	}})
	session, err := driver.Bind(context.Background(), service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	return session
}

func phoneBuildSettings() TaskBuildOptions {
	return TaskBuildOptions{AppID: appID, AllowedOrigins: []string{"https://approved.example"}, Build: &protocol.Build{
		InstallMode: "android_oss", Delivery: "phone", FileHash: hardwareDigest("approved APK"), ExpectedVersion: "2.0",
		OSSURL: phoneBuildURL, InstallTimeoutMs: 10_000,
	}}
}

func TestPhoneAPKSkipsLinkWhenExactVersionAndBytesAreInstalled(t *testing.T) {
	settings := phoneBuildSettings()
	remote := phoneBuildFixture{hash: settings.Build.FileHash, version: "2.0", locked: true}
	session := newPhoneBuildSession(t, &remote)
	beforeOpen := func(context.Context, time.Time) error {
		t.Fatal("exact already installed build requested a mutation")
		return nil
	}
	if err := session.PreparePhoneAPK(context.Background(), settings, true, time.Time{}, beforeOpen); err != nil || remote.opens != 0 {
		t.Fatalf("exact installed build was not reused: err=%v opens=%d", err, remote.opens)
	}
	remote.hash = hardwareDigest("different APK with the same version")
	if err := session.PreparePhoneAPK(context.Background(), settings, false, time.Time{}, nil); !errors.Is(err, ErrTaskBuildMismatch) || remote.opens != 0 {
		t.Fatalf("verification incorrectly accepted the wrong bytes: err=%v opens=%d", err, remote.opens)
	}
}

func TestPhoneAPKRecordsOriginalDeadlineBeforeOneOpenAndResumesWithoutReplay(t *testing.T) {
	settings := phoneBuildSettings()
	remote := phoneBuildFixture{hash: hardwareDigest("old APK"), version: "1.0"}
	session := newPhoneBuildSession(t, &remote)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var storedDeadline time.Time
	beforeOpen := func(ctx context.Context, deadline time.Time) error {
		if remote.opens != 0 || !storedDeadline.IsZero() || deadline.IsZero() || time.Until(deadline) <= 0 {
			t.Fatalf("invalid deadline before phone action: %v opens=%d", deadline, remote.opens)
		}
		if actual, _ := ctx.Deadline(); !actual.Equal(deadline) {
			t.Fatalf("open uses a different deadline than the one persisted: %v vs %v", actual, deadline)
		}
		storedDeadline = deadline
		return nil
	}
	remote.onOpen = func() error {
		if storedDeadline.IsZero() {
			t.Fatal("phone action preceded the durable hook")
		}
		cancel()
		return ctx.Err()
	}
	if err := session.PreparePhoneAPK(ctx, settings, true, time.Time{}, beforeOpen); !errors.Is(err, context.Canceled) || remote.opens != 1 {
		t.Fatalf("lost ADB response did not preserve one authorized open: err=%v opens=%d", err, remote.opens)
	}
	remote.hash, remote.version = settings.Build.FileHash, settings.Build.ExpectedVersion
	beforeOpen = func(context.Context, time.Time) error {
		t.Fatal("recovery reopened the APK link")
		return nil
	}
	if err := session.PreparePhoneAPK(context.Background(), settings, true, storedDeadline, beforeOpen); err != nil || remote.opens != 1 {
		t.Fatalf("original wait did not resume verification only: err=%v opens=%d", err, remote.opens)
	}
}

func TestPhoneAPKTimesOutWithWrongBuild(t *testing.T) {
	settings := phoneBuildSettings()
	remote := phoneBuildFixture{hash: settings.Build.FileHash, version: "2.1"}
	session := newPhoneBuildSession(t, &remote)
	deadline := time.Now().Add(60 * time.Millisecond)
	if err := session.PreparePhoneAPK(context.Background(), settings, false, deadline, nil); !errors.Is(err, ErrPhoneInstallTimeout) || remote.opens != 0 {
		t.Fatalf("wait accepted a version mismatch instead of timing out: err=%v opens=%d", err, remote.opens)
	}
}

func TestPhoneAPKRequiresApprovedOriginUnlockedScreenAndLiveAuthorization(t *testing.T) {
	settings := phoneBuildSettings()
	remote := phoneBuildFixture{locked: true}
	session := newPhoneBuildSession(t, &remote)
	denied := errors.New("lease expired")
	checks := 0
	beforeOpen := func(context.Context, time.Time) error {
		checks++
		return denied
	}
	settings.AllowedOrigins = []string{"https://foreign.example"}
	if err := session.PreparePhoneAPK(context.Background(), settings, true, time.Time{}, beforeOpen); !errors.Is(err, ErrTaskArtifact) || checks != 0 {
		t.Fatalf("unapproved origin reached authorization: %v", err)
	}
	settings.AllowedOrigins = []string{"https://approved.example"}
	if err := session.PreparePhoneAPK(context.Background(), settings, true, time.Time{}, beforeOpen); err == nil || checks != 0 {
		t.Fatalf("locked phone reached authorization: %v", err)
	}
	remote.locked = false
	if err := session.PreparePhoneAPK(context.Background(), settings, true, time.Time{}, beforeOpen); !errors.Is(err, denied) || checks != 1 || remote.opens != 0 {
		t.Fatalf("lease denial opened the link: err=%v opens=%d", err, remote.opens)
	}
}

func TestPhoneAPKPropagatesIdentityChangeAndRedactsOpenErrors(t *testing.T) {
	settings := phoneBuildSettings()
	remote := phoneBuildFixture{}
	session := newPhoneBuildSession(t, &remote)
	beforeOpen := func(context.Context, time.Time) error { return nil }
	remote.onOpen = func() error {
		remote.base.serial = "different-phone"
		return errors.New("unexpected ADB error for " + phoneBuildURL)
	}
	if err := session.PreparePhoneAPK(context.Background(), settings, true, time.Time{}, beforeOpen); !errors.Is(err, ErrIdentity) || remote.opens != 1 {
		t.Fatalf("identity change wasn’t preserved: err=%v opens=%d", err, remote.opens)
	}
	if err := session.PreparePhoneAPK(context.Background(), settings, true, time.Now().Add(time.Second), nil); !errors.Is(err, ErrIdentity) || remote.opens != 1 {
		t.Fatalf("resumed wait lost the identity error: err=%v opens=%d", err, remote.opens)
	}
	session = newPhoneBuildSession(t, &remote)
	remote.onOpen = func() error { return errors.New(phoneBuildURL) }
	var messages []string
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	settings.Report = func(detail string) {
		messages = append(messages, detail)
		if detail == protocol.InstallAndroidDownload {
			cancel()
		}
	}
	err := session.PreparePhoneAPK(ctx, settings, true, time.Time{}, beforeOpen)
	if !errors.Is(err, context.Canceled) || strings.Contains(err.Error()+strings.Join(messages, "\n"), "FIXTURE_CAPABILITY") || remote.opens != 2 {
		t.Fatalf("failed opener did not remain private: err=%v opens=%d", err, remote.opens)
	}
}
