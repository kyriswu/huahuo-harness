//go:build darwin && cgo

package main

import (
	"context"
	"errors"
	"io"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"huahuo.dev/harness/runner/cloud"
)

type menuTestSource struct {
	candidates chan string
	downloads  chan struct{}
}

func (s menuTestSource) LatestMacRelease(ctx context.Context, arch string, preview bool) (*cloud.MacRelease, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case v := <-s.candidates:
		if v == "error" {
			return nil, errors.New("offline")
		}
		if v == "" {
			return nil, nil
		}
		return &cloud.MacRelease{Version: v, Arch: arch}, nil
	}
}
func (s menuTestSource) DownloadMacRelease(ctx context.Context, r cloud.MacRelease, out io.Writer) error {
	s.downloads <- struct{}{}
	_, err := io.WriteString(out, "fixture")
	return err
}

type menuTestDrain struct {
	ready   chan struct{}
	release chan bool
}

func (d menuTestDrain) Reserve() (<-chan struct{}, func(), bool) {
	return d.ready, func() { d.release <- true }, true
}

func TestMenuChecksConfirmsExactReleaseAndDrainsBeforeSingleInstall(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	clicks := make(chan struct{})
	source := menuTestSource{make(chan string, 1), make(chan struct{}, 2)}
	drain := menuTestDrain{make(chan struct{}), make(chan bool, 1)}
	states := make(chan string, 16)
	stopped := make(chan bool, 1)
	installed := make(chan string, 2)
	u := menuUpdater{current: "0.1.17", arch: "arm64", preview: true, source: source, drain: drain, stop: func() { stopped <- true }, report: func(s string, b bool) { states <- s }, install: func(ctx context.Context, r cloud.MacRelease, path string) error {
		p, err := os.ReadFile(path)
		if string(p) != "fixture" {
			return errors.New("bad file")
		}
		installed <- r.Version
		return err
	}}
	done := make(chan struct{})
	go func() { defer close(done); u.run(ctx, clicks) }()
	expect := func(want string) {
		t.Helper()
		select {
		case got := <-states:
			if !strings.Contains(got, want) {
				t.Fatalf("state %q, wanted %q", got, want)
			}
		case <-ctx.Done():
			t.Fatalf("no state %q", want)
		}
	}
	check := func(v, want string) {
		t.Helper()
		source.candidates <- v
		select {
		case clicks <- struct{}{}:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		expect("正在检查")
		expect(want)
	}
	expect("检查更新")
	check("error", "检查失败")
	check("", "暂无")
	check("0.1.17", "已是最新版")
	check("0.1.16", "已是最新版")
	check("0.2.1", "更新到 0.2.1")
	check("0.2.2", "更新到 0.2.2")
	check("0.2.2", "等待当前任务")
	select {
	case clicks <- struct{}{}:
		t.Fatal("accepted repeat click while waiting")
	case <-source.downloads:
		t.Fatal("downloaded before idle")
	default:
	}
	close(drain.ready)
	expect("正在下载")
	expect("正在校验并安装")
	expect("更新完成")
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("menu update did not finish")
	}
	if len(installed) != 1 || <-installed != "0.2.2" || len(stopped) != 1 || len(source.downloads) != 1 || len(drain.release) != 1 {
		t.Fatal("expected one verified install and one restart")
	}
}

func TestMenuInstallFailureReleasesReservation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	d := menuTestDrain{make(chan struct{}), make(chan bool, 1)}
	close(d.ready)
	s := menuTestSource{downloads: make(chan struct{}, 1)}
	u := menuUpdater{source: s, drain: d, report: func(string, bool) {}, stop: func() { t.Fatal("failed installation stopped runner") }, install: func(context.Context, cloud.MacRelease, string) error { return errors.New("failed installation") }}
	if err := u.apply(ctx, cloud.MacRelease{Version: "0.2.2"}); err == nil || len(d.release) != 1 {
		t.Fatal("failed update kept the reservation")
	}
}

func TestMenuChecksLocalPreviewWithoutInstalling(t *testing.T) {
	// Packaging hosts may opt in to the complete payload/identity validation.
	p := os.Getenv("HARNESS_TEST_MAC_MENU_PKG")
	if p == "" {
		t.Skip("local package not supplied")
	}
	ver := os.Getenv("HARNESS_TEST_MAC_MENU_VERSION")
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyMenuPackage(context.Background(), p, cloud.MacRelease{Version: ver, Arch: runtime.GOARCH}, home, ""); err != nil {
		t.Fatal(err)
	}
}

func TestSignedAppCannotSelectPreviewUsingPlistFlag(t *testing.T) {
	for _, tc := range []struct {
		signature, team   string
		flag, preview, ok bool
	}{
		{"TeamIdentifier=AB12345678\n", "AB12345678", true, false, true},
		{"TeamIdentifier=AB12345678\n", "", true, false, true},
		{"TeamIdentifier=AB12345678\n", "ZZ12345678", true, false, false},
		{"Signature=adhoc\nTeamIdentifier=not set\n", "", true, true, true},
		{"Signature=adhoc\nTeamIdentifier=not set\n", "AB12345678", true, false, false},
	} {
		preview, team, ok := installedUpdateChannel(tc.signature, tc.flag, tc.team)
		if ok != tc.ok || ok && preview != tc.preview || ok && !preview && team != "AB12345678" {
			t.Fatal(tc, preview, team, ok)
		}
	}
}
