package android

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnsureHelperPackages(t *testing.T) {
	for _, test := range []struct {
		name                               string
		server, runner, registered, reject bool
		installs                           int
		wantErr                            bool
	}{
		{"ready", true, true, true, false, 0, false},
		{"missing both", false, false, false, false, 2, false},
		{"missing test package", true, false, false, false, 1, false},
		{"target missing despite registered test", false, true, true, false, 1, false},
		{"only test APK changed", true, true, true, false, 1, false},
		{"install success but old APK remains", true, true, true, false, 1, true},
		{"in-use old build", true, true, true, false, 0, true},
		{"registration broken", true, true, false, false, 2, false},
		{"system denies install", false, false, false, true, 1, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			for _, name := range []string{"server.apk", "server-test.apk"} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte("fixture"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			f := fixture{serial: testSerial, foreground: activities}
			installed := map[string]bool{serverPackage: test.server, serverPackage + ".test": test.runner}
			digest := fmt.Sprintf("%x", sha256.Sum256([]byte("fixture")))
			upgraded := test.name == "only test APK changed" || test.name == "install success but old APK remains" || test.name == "in-use old build"
			oldTest := upgraded
			registered := test.registered
			installs := 0
			opts := Options{ADBPath: "adb-fixture", HelperAPKDir: dir}
			opts.Run = func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				cmd := strings.Join(args, " ")
				if strings.HasPrefix(cmd, "-t 41 shell pm list packages ") {
					p := args[len(args)-1]
					if installed[p] {
						return []byte("package:" + p), nil
					}
					return nil, nil
				}
				if strings.HasPrefix(cmd, "-t 41 shell dumpsys package ") || cmd == "-t 41 shell pidof "+serverPackage {
					return nil, nil
				}
				if cmd == "-t 41 shell ps -A -o PID,PPID,ARGS" {
					if test.name == "in-use old build" {
						return []byte("PID PPID ARGS\n34 1 " + serverPackage + "\n"), nil
					}
					return []byte("PID PPID ARGS\n1 0 init\n"), nil
				}
				if strings.HasPrefix(cmd, "-t 41 shell sha256sum ") {
					if oldTest && strings.Contains(cmd, serverPackage+".test/") {
						return []byte(strings.Repeat("0", 64) + "  " + args[len(args)-1]), nil
					}
					return []byte(digest + "  " + args[len(args)-1]), nil
				}
				if cmd == "-t 41 shell pm list instrumentation "+serverPackage {
					if registered {
						return []byte("instrumentation:" + instrument + " (target=" + serverPackage + ")"), nil
					}
					return nil, nil
				}
				if strings.HasPrefix(cmd, "-t 41 shell pm path ") {
					p := args[len(args)-1]
					if installed[p] {
						return []byte("package:/data/app/" + p + "/base.apk\n"), nil
					}
					return nil, nil
				}
				if len(args) > 3 && args[2] == "install" {
					installs++
					if test.reject {
						return nil, ErrAPKInstallRestricted
					}
					p := serverPackage
					if strings.HasSuffix(args[len(args)-1], "server-test.apk") {
						p += ".test"
						if test.name != "install success but old APK remains" {
							oldTest = false
						}
					} else if upgraded {
						t.Fatal("matching server APK was reinstalled")
					}
					installed[p] = true
					registered = installed[serverPackage] && installed[serverPackage+".test"]
					return []byte("Success"), nil
				}
				return f.run(ctx, limit, exe, args...)
			}
			session, err := New(opts).Bind(context.Background(), service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			if upgraded {
				err = session.ensureHelper(t.Context(), true, nil)
			} else {
				err = session.EnsureHelperInstalled(context.Background())
			}
			if (err != nil) != test.wantErr || installs != test.installs {
				t.Fatalf("installs=%d error=%v", installs, err)
			}
			if test.reject && !errors.Is(err, ErrHelperApproval) {
				t.Fatal("missing actionable installation failure")
			}
			if test.name == "in-use old build" && !errors.Is(err, errForeignHelper) {
				t.Fatal(err)
			}
			if err == nil {
				if err = session.EnsureHelperInstalled(context.Background()); err != nil || installs != test.installs {
					t.Fatal("reinstalled working helper", err, installs)
				}
			}
		})
	}
}
