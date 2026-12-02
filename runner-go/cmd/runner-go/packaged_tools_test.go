package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPackagedAndroidTools(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "花火 Runner.app", "Contents", "Resources", "bin")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"adb", "aapt2"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0700); err != nil {
			t.Fatal(err)
		}
	}
	executable := filepath.Join(dir, "runner-go")
	var defaults config
	helpers := usePackagedTools(&defaults, executable, "darwin")
	if helpers != filepath.Join(filepath.Dir(dir), "uiautomator2") {
		t.Fatal("bundle helper packages missing")
	}
	if defaults.AAPT2Path != filepath.Join(dir, "aapt2") || defaults.ADBPath != filepath.Join(dir, "adb") {
		t.Fatal("bundle tools missing")
	}
	pinned := config{AAPT2Path: "/custom/aapt2", ADBPath: "/custom/adb"}
	usePackagedTools(&pinned, executable, "darwin")
	if pinned.AAPT2Path != "/custom/aapt2" || pinned.ADBPath != "/custom/adb" {
		t.Fatal("explicit paths were replaced")
	}
	var native config
	main := filepath.Join(filepath.Dir(filepath.Dir(dir)), "MacOS", "HuahuoRunner")
	usePackagedTools(&native, main, "darwin")
	if native.ADBPath != defaults.ADBPath || native.AAPT2Path != defaults.AAPT2Path {
		t.Fatal("native menu agent did not find packaged Android tools")
	}
	var standalone config
	usePackagedTools(&standalone, filepath.Join(t.TempDir(), "runner-go"), "darwin")
	if standalone.AAPT2Path != "" || standalone.ADBPath != "" {
		t.Fatal("standalone runner picked up bundled tools")
	}
}
