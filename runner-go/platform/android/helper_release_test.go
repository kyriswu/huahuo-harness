package android

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const watcherPIDFixture = "3456"

func TestGuardWatcherOnDeviceShell(t *testing.T) {
	owner := strings.Repeat("a", 64)
	argv := []string{"/system/bin/app_process64", "/system/bin", "com.android.commands.am.Am", "instrument", "-w", "-e", "disableAnalytics", "true", "-e", ownerCapability, owner, instrument}
	for _, tc := range []struct{ name, fileOwner, statStart, expect string }{
		{"ours", owner, "15400", "signal -TERM 3456\nsignalled"},
		{"PID reused", owner, "15401", "changed"},
		{"different owner", strings.Repeat("b", 64), "15400", "changed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			proc := t.TempDir()
			dir := filepath.Join(proc, watcherPIDFixture)
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			argv[10] = tc.fileOwner
			if err := os.WriteFile(filepath.Join(dir, "cmdline"), []byte(strings.Join(argv, "\x00")+"\x00"), 0600); err != nil {
				t.Fatal(err)
			}
			stat := watcherPIDFixture + " (odd ) name) S " + strings.Repeat("0 ", 18) + tc.statStart + " 0\n"
			if _, err := watcherStart([]byte(stat), watcherPIDFixture); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(stat), 0600); err != nil {
				t.Fatal(err)
			}
			probe := fmt.Sprintf(signalWatcherScript, watcherPIDFixture, owner, "15400")
			probe = strings.ReplaceAll(probe, "/proc/", "$FAKE_PROC/")
			cmd := exec.Command("/bin/sh", "-c", "kill() { echo signal \"$@\"; }\n"+probe)
			cmd.Env = append(os.Environ(), "FAKE_PROC="+proc)
			out, err := cmd.CombinedOutput()
			if err != nil || strings.TrimSpace(string(out)) != tc.expect {
				t.Fatalf("guard returned %q, error %v", out, err)
			}
		})
	}
}

func TestReleaseWatcherIsScopedAndConfirmsExit(t *testing.T) {
	owner := strings.Repeat("a", 64)
	line := "3456 1 app_process /system/bin com.android.commands.am.Am instrument -w -e disableAnalytics true -e " + ownerCapability + " " + owner + " " + instrument + "\n"
	foreign := strings.Replace(line, owner, strings.Repeat("b", 64), 1)
	for _, tc := range []struct {
		name, owner, first, second, after string
		hardwareChange, signal, released  bool
		want                              error
	}{
		{name: "gone", owner: owner},
		{name: "invalid owner", owner: "x", first: line, want: errForeignHelper},
		{name: "foreign", owner: owner, first: foreign, want: errForeignHelper},
		{name: "competing caller", owner: owner, first: line + foreign, want: errForeignHelper},
		{name: "foreign HTTP session", owner: owner, first: line, want: errForeignHelper},
		{name: "replacement", owner: owner, first: line, second: strings.Replace(line, "3456 ", "4567 ", 1), want: errForeignHelper},
		{name: "hardware changed", owner: owner, first: line, hardwareChange: true, want: ErrIdentity},
		{name: "gone after lookup", owner: owner, first: line},
		{name: "signalled and gone", owner: owner, first: line, second: line, signal: true, released: true},
		{name: "still alive", owner: owner, first: line, second: line, after: line, signal: true, want: context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := fixture{serial: testSerial}
			ctx, stop := context.WithTimeout(context.Background(), 250*time.Millisecond)
			defer stop()
			reads, signals := 0, 0
			d := New(Options{ADBPath: "adb-fixture", Run: func(ctx context.Context, limit int, exe string, args ...string) ([]byte, error) {
				cmd := strings.Join(args, " ")
				switch {
				case cmd == "-t 41 shell ps -A -o PID,PPID,ARGS":
					reads++
					table := tc.after
					if reads == 1 {
						table = tc.first
					} else if reads == 2 {
						table = tc.second
					}
					return []byte("PID PPID ARGS\n" + table), nil
				case cmd == "-t 41 shell cat /proc/3456/stat":
					if tc.hardwareChange {
						f.serial = "other-phone"
					}
					return []byte("3456 (app_process) S " + strings.Repeat("0 ", 18) + "15400\n"), nil
				case strings.Contains(cmd, "kill -TERM"):
					if len(args) != 4 || args[3] != fmt.Sprintf(signalWatcherScript, "3456", owner, "15400") {
						t.Fatal("unexpected signal command")
					}
					signals++
					return []byte("signalled"), nil
				}
				return f.run(ctx, limit, exe, args...)
			}})
			s, err := d.Bind(ctx, service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			guards := 0
			released, err := s.releaseWatcher(ctx, tc.owner, func(context.Context) error {
				guards++
				if tc.name == "foreign HTTP session" {
					return errForeignHelper
				}
				return nil
			})
			if guards > 1 || (guards == 1) != (tc.first == line && tc.owner == owner) {
				t.Fatalf("ownership guard called %d times", guards)
			}
			if !errors.Is(err, tc.want) || released != tc.released || signals > 1 || (signals == 1) != tc.signal {
				t.Fatalf("released=%v, error=%v, signals=%d", released, err, signals)
			}
		})
	}
}
