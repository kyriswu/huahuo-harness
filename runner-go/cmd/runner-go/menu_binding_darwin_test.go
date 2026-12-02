//go:build darwin && cgo

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfiguredBindingSite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	for data, expected := range map[string]string{`{"adbPath":"/custom/tools/adb"}`: teamCloud, `{"cloudUrl":"http://127.0.0.1:4788/admin"}`: "http://127.0.0.1:4788"} {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if got := configuredTeam(path); got != expected {
			t.Errorf("%s resolved to %s", data, got)
		}
	}
}
