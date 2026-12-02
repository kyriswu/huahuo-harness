package android

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAPKVerifiesBytesAndManifestAndRechecksInstalledBuild(t *testing.T) {
	ctx := context.Background()
	apk := filepath.Join(t.TempDir(), "fixture.apk")
	const body = "signed APK fixture"
	if err := os.WriteFile(apk, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	hash := hardwareDigest(body)
	installed := false
	manifestApp := appID
	installs := 0
	f := fixture{serial: testSerial}
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if binary == "aapt2-fixture" {
			if len(args) != 3 || args[0] != "dump" || args[1] != "badging" || args[2] == apk {
				t.Fatalf("manifest did not use the private APK snapshot: %v", args)
			}
			got, err := os.ReadFile(args[2])
			if err != nil || string(got) != body {
				t.Fatalf("unexpected snapshot with error %v", err)
			}
			return []byte("package: name='" + manifestApp + "' versionCode='20' versionName='2.0'\n"), nil
		}
		if len(args) > 2 && args[0] == "-t" && args[1] == "41" {
			switch strings.Join(args[2:], " ") {
			case "shell pm list packages " + appID:
				if installed {
					return []byte("package:" + appID + "\n"), nil
				}
				return nil, nil
			case "shell pm path " + appID:
				return []byte("package:/data/app/~~Ab_C==/test-app/base.apk\n"), nil
			case "shell sha256sum /data/app/~~Ab_C==/test-app/base.apk":
				return []byte(hash + "  /data/app/~~Ab_C==/test-app/base.apk\n"), nil
			case "shell dumpsys package " + appID:
				return []byte("  versionName=2.0\n"), nil
			}
			if args[2] == "install" {
				installs++
				if len(args) != 8 || strings.Join(args[3:7], " ") != "--no-incremental -r --pkg "+appID || args[7] == apk {
					t.Fatalf("unsafe install args: %v", args)
				}
				installed = true
				return []byte("Success\n"), nil
			}
		}
		return f.run(ctx, limit, binary, args...)
	}})
	session, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	config := APKInstallOptions{Path: apk, AppID: appID, SHA256: hash, ExpectedVersion: "2.0", AAPT2Path: "aapt2-fixture"}
	wrong := config
	wrong.SHA256 = strings.Repeat("0", 64)
	if err := session.InstallAPK(ctx, wrong); !errors.Is(err, ErrAPKVerification) || installs != 0 {
		t.Fatalf("unexpected unverified install %v count %d", err, installs)
	}
	manifestApp = "com.example.other"
	if err := session.InstallAPK(ctx, config); !errors.Is(err, ErrAPKVerification) || installs != 0 {
		t.Fatalf("unexpected foreign install %v count %d", err, installs)
	}
	manifestApp = appID
	denied := config
	leaseLost := errors.New("lease no longer active")
	denied.BeforeInstall = func(context.Context) error { return leaseLost }
	if err := session.InstallAPK(ctx, denied); !errors.Is(err, leaseLost) || installs != 0 {
		t.Fatalf("install attempted without lease: %v count %d", err, installs)
	}
	if err := session.InstallAPK(ctx, config); err != nil || installs != 1 {
		t.Fatalf("install failed %v count %d", err, installs)
	}
	config.Path = "unneeded.apk"
	if err := session.InstallAPK(ctx, config); err != nil || installs != 1 {
		t.Fatalf("exact on-device build not reused: %v count %d", err, installs)
	}
}

func TestPhoneDownloadRejectsUnapprovedOriginAndShellQuotesURL(t *testing.T) {
	ctx := context.Background()
	f := fixture{serial: testSerial}
	raw := "https://approved.example/download.apk?one=v&two=$(ignored)&owner='literal'"
	opened := 0
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if len(args) == 10 && args[2] == "shell" && args[3] == "am" {
			opened++
			want := `'https://approved.example/download.apk?one=v&two=$(ignored)&owner='\''literal'\'''`
			if args[0] != "-t" || args[1] != "41" || args[9] != want {
				t.Fatalf("wrong ADB route or unsafe download command: %v", args)
			}
			return []byte("Status: ok\n"), nil
		}
		return f.run(ctx, limit, binary, args...)
	}})
	session, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	if err := session.OpenDownload(ctx, raw, []string{"https://other.example"}); !errors.Is(err, ErrAPKVerification) {
		t.Fatalf("unapproved URL result = %v", err)
	}
	if err := session.OpenDownload(ctx, raw, []string{"https://approved.example"}); err != nil || opened != 1 {
		t.Fatalf("approved URL was not opened safely: %v count %d", err, opened)
	}
}

func TestActivePackageVersionUsesOnlyInstalledPackage(t *testing.T) {
	body := "Packages:\r\n  Package [com.example.app] (42):\r\n    versionCode=19 minSdk=29 targetSdk=36\r\n    versionName=1.9\r\nHidden system packages:\r\n  Package [com.example.app] (8):\r\n    versionCode=1 minSdk=21\r\n    versionName=0.1\r\n"
	name, code := activePackageVersion(body, "com.example.app")
	if name != "1.9" || code != "19" {
		t.Fatalf("reported %q (%s)", name, code)
	}
	if _, code := activePackageVersion(body, "com.example.missing"); code != "" {
		t.Fatal("reported the version of a different package")
	}
}

func TestNativeAPKConfirmationUsesOnlyReadableInstallerAndPreservesDecline(t *testing.T) {
	const cancelMessage = "adb: failed to install hidden.apk: Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]"
	script := filepath.Join(t.TempDir(), "adb-fixture")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nprintf '%s\\n' '"+cancelMessage+"' >&2\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	output, err := ExecCommand(context.Background(), smallLimit, script, "-t", "41", "install")
	if !errors.Is(err, ErrAPKInstallCancelled) || len(output) != 0 {
		t.Fatalf("native cancel was lost or exposed raw output: %q %v", output, err)
	}
	if apkInstallCancelled([]byte("Failure [INSTALL_FAILED_USER_RESTRICTED: User restriction prevents installing]")) {
		t.Fatal("a device policy restriction was mistaken for a human refusal")
	}
	if installerInFront([]byte("mCurrentFocus=Window{xyz u0 com.miui.securitycenter/.MainActivity}")) {
		t.Fatal("an unrelated settings page was treated as an installation prompt")
	}
	accepted := make(chan struct{})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	remote := fixture{serial: testSerial}
	installs := 0
	driver := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
		if len(args) > 2 && args[0] == "-t" && args[1] == "41" {
			if args[2] == "install" {
				installs++
				select {
				case <-accepted:
					return []byte("Success\n"), nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			if strings.Join(args[2:], " ") == "shell dumpsys window displays" {
				return []byte("  mCurrentFocus=Window{xyz u0 com.miui.securitycenter/.permcenter.install.AdbInstallActivity}"), nil
			}
		}
		return remote.run(ctx, limit, binary, args...)
	}})
	session, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	output, err = session.runAPKInstall(ctx, 6*time.Second, appID, "/tmp/verified.apk", func(message string) {
		if !strings.Contains(message, "点「安装」") {
			t.Errorf("unhelpful installer prompt: %s", message)
		}
		close(accepted) // The system installer had been waiting while the hint was displayed.
	})
	if err != nil || !installStatus(output, "Success") || installs != 1 {
		t.Fatalf("the original install was not completed once: %q %v installs=%d", output, err, installs)
	}
}
