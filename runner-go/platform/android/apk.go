package android

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
	"unicode"
)

const maxAPKBytes = 512 * 1024 * 1024

var (
	ErrAPKVerification      = errors.New("Android APK identity or build could not be verified")
	ErrAPKInstall           = errors.New("Android did not confirm installation of the APK")
	ErrAPKInstallCancelled  = errors.New("Android reported that the user cancelled installation")
	ErrAPKInstallRestricted = errors.New("Android restricted installation")
	installedAPKPath        = regexp.MustCompile(`^package:(/[A-Za-z0-9._/+=@:%~-]+\.apk)$`)
	versionName             = regexp.MustCompile(`(?m)^[\t ]*versionName=([^\r\n]*)\r?$`)
	manifestPackage         = regexp.MustCompile(`(?:^|[ \t])name='([^']*)'`)
	versionCode             = regexp.MustCompile(`(?m)^[\t ]*versionCode=([0-9]+)(?:[\t ]|\r?$)`)
	manifestVersion         = regexp.MustCompile(`(?:^|[ \t])versionName='([^']*)'`)
)

type APKState struct {
	Installed bool
	Version   string
	SHA256    string
}

type APKInstallOptions struct {
	Path            string
	AppID           string
	SHA256          string
	ExpectedVersion string
	AAPT2Path       string
	Timeout         time.Duration
	BeforeInstall   func(context.Context) error
	Report          func(string)
}

// InstalledVersion reads package-manager metadata without hashing the APK on the phone.
func (s *Session) InstalledVersion(ctx context.Context, appID string) (string, string, error) {
	if !validApp(appID) {
		return "", "", ErrAPKVerification
	}
	if err := s.Verify(ctx); err != nil {
		return "", "", err
	}
	body, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "package", appID)
	if err != nil {
		return "", "", err
	}
	name, code := activePackageVersion(string(body), appID)
	if code == "" {
		return "", "", ErrAPKVerification
	}
	return name, code, nil
}

func activePackageVersion(body, appID string) (string, string) {
	_, packages, ok := strings.Cut("\n"+strings.ReplaceAll(body, "\r\n", "\n"), "\nPackages:\n")
	if !ok {
		return "", ""
	}
	selected := false
	var metadata []string
	for _, line := range strings.Split(packages, "\n") {
		if len(line) > 0 && line[0] != ' ' && line[0] != '\t' {
			break
		}
		if strings.HasPrefix(line, "  Package [") {
			if selected {
				break
			}
			selected = strings.HasPrefix(line, "  Package ["+appID+"]")
		} else if selected {
			metadata = append(metadata, line)
		}
	}
	current := strings.Join(metadata, "\n")
	return strings.TrimSpace(oneValue(current, versionName)), oneValue(current, versionCode)
}

func (s *Session) InstalledAPK(ctx context.Context, appID string) (APKState, error) {
	var result APKState
	if !validApp(appID) {
		return result, ErrAPKVerification
	}
	if err := s.Verify(ctx); err != nil {
		return result, err
	}
	list, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pm", "list", "packages", appID)
	if err != nil {
		return result, err
	}
	for _, line := range strings.Split(string(list), "\n") {
		if strings.TrimSpace(line) == "package:"+appID {
			result.Installed = true
			break
		}
	}
	if !result.Installed {
		return result, s.Verify(ctx)
	}
	manifest, err := s.command(ctx, hierarchyLimit, commandTimeout, "shell", "dumpsys", "package", appID)
	if err != nil {
		return result, err
	}
	result.Version = oneValue(string(manifest), versionName)
	paths, err := s.command(ctx, smallLimit, commandTimeout, "shell", "pm", "path", appID)
	if err != nil {
		return result, err
	}
	// One standalone APK cannot match an installation made from split APKs.
	path := installedAPKPath.FindStringSubmatch(strings.TrimSpace(string(paths)))
	if len(path) == 2 {
		sum, err := s.command(ctx, smallLimit, 8*time.Second, "shell", "sha256sum", path[1])
		if err != nil {
			return result, err
		}
		if fields := strings.Fields(string(sum)); len(fields) == 2 && hashPattern.MatchString(fields[0]) && fields[1] == path[1] {
			result.SHA256 = fields[0]
		}
	}
	return result, s.Verify(ctx)
}

func (a APKState) Matches(hash, version string) bool {
	return a.Installed && hashPattern.MatchString(hash) && a.SHA256 == hash && (version == "" || a.Version == version)
}

type guardedReader struct {
	context.Context
	io.Reader
}

func (r guardedReader) Read(p []byte) (int, error) {
	if err := r.Context.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func snapshotAPK(ctx context.Context, source, target, expectedHash string) error {
	info, err := os.Stat(source)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxAPKBytes {
		return ErrAPKVerification
	}
	input, err := os.Open(source)
	if err != nil {
		return ErrAPKVerification
	}
	defer input.Close()
	info, err = input.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxAPKBytes {
		return ErrAPKVerification
	}
	output, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return ErrAPKVerification
	}
	digest := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(output, digest), io.LimitReader(guardedReader{ctx, input}, maxAPKBytes+1))
	closeErr := output.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	if copyErr != nil || closeErr != nil || n <= 0 || n > maxAPKBytes || fmt.Sprintf("%x", digest.Sum(nil)) != expectedHash {
		return ErrAPKVerification
	}
	return nil
}

func locateAAPT2() string {
	for _, root := range sdkRoots() {
		if root == "" {
			continue
		}
		candidates, _ := filepath.Glob(filepath.Join(root, "build-tools", "*", "aapt2"))
		slices.Sort(candidates)
		slices.Reverse(candidates)
		for _, path := range candidates {
			if executable(path) {
				return path
			}
		}
	}
	return "aapt2"
}

func installStatus(output []byte, exact string) bool {
	for _, line := range strings.Split(string(output), "\n") {
		if strings.TrimSpace(line) == exact {
			return true
		}
	}
	return false
}

func (s *Session) InstallAPK(ctx context.Context, options APKInstallOptions) error {
	return s.installAPK(ctx, options, func(path string) error {
		return snapshotAPK(ctx, options.Path, path, options.SHA256)
	})
}

func (s *Session) installAPK(ctx context.Context, options APKInstallOptions, snapshot func(string) error) error {
	if !validApp(options.AppID) || !hashPattern.MatchString(options.SHA256) {
		return ErrAPKVerification
	}
	state, err := s.InstalledAPK(ctx, options.AppID)
	if err != nil {
		return err
	}
	if state.Matches(options.SHA256, options.ExpectedVersion) {
		return nil
	}
	dir, err := os.MkdirTemp("", "harness-android-apk-")
	if err != nil {
		return ErrAPKVerification
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "verified.apk")
	if err := snapshot(path); err != nil {
		return err
	}
	aapt2 := options.AAPT2Path
	if aapt2 == "" {
		aapt2 = locateAAPT2()
	}
	output, err := s.driver.run(ctx, hierarchyLimit, 12*time.Second, aapt2, "dump", "badging", path)
	if err != nil {
		return err
	}
	first := ""
	for _, line := range strings.Split(string(output), "\n") {
		if strings.HasPrefix(line, "package: ") {
			first = line
			break
		}
	}
	packageName := manifestPackage.FindStringSubmatch(first)
	version := manifestVersion.FindStringSubmatch(first)
	if len(packageName) != 2 || packageName[1] != options.AppID ||
		(options.ExpectedVersion != "" && (len(version) != 2 || version[1] != options.ExpectedVersion)) {
		return ErrAPKVerification
	}
	if options.BeforeInstall != nil {
		if err := options.BeforeInstall(ctx); err != nil {
			return err
		}
	}
	if err := s.Verify(ctx); err != nil {
		return err
	}
	timeout := options.Timeout
	switch {
	case timeout <= 0:
		timeout = 2 * time.Minute
	case timeout > 10*time.Minute:
		timeout = 10 * time.Minute
	}
	// Package Manager is responsible for signer compatibility and disallowing a downgrade.
	result, err := s.runAPKInstall(ctx, timeout, options.AppID, path, options.Report)
	if errors.Is(err, ErrAPKInstallCancelled) || apkInstallCancelled(result) {
		return ErrAPKInstallCancelled
	}
	if err != nil || !installStatus(result, "Success") {
		// The package manager may have committed just before a lost or
		// timed-out reply. Check the installed bytes once without resubmitting.
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if state, readErr := s.InstalledAPK(ctx, options.AppID); readErr == nil && state.Matches(options.SHA256, options.ExpectedVersion) {
			return nil
		} else if errors.Is(readErr, ErrIdentity) {
			return readErr
		}
		if err != nil {
			return err
		}
		return ErrAPKInstall
	}
	state, err = s.InstalledAPK(ctx, options.AppID)
	if err != nil {
		return err
	}
	if !state.Matches(options.SHA256, options.ExpectedVersion) {
		return ErrAPKVerification
	}
	return nil
}

// ADB install may wait for a system prompt on some devices. While its original
// command is pending, read only the focused window on the bound transport.
func (s *Session) runAPKInstall(ctx context.Context, timeout time.Duration, app, path string, report func(string)) ([]byte, error) {
	return s.watchAPKInstall(ctx, report, func() ([]byte, error) {
		return s.command(ctx, smallLimit, timeout, "install", "--no-incremental", "-r", "--pkg", app, path)
	})
}

func (s *Session) watchAPKInstall(ctx context.Context, report func(string), install func() ([]byte, error)) ([]byte, error) {
	if report == nil {
		return install()
	}
	type reply struct {
		output []byte
		err    error
	}
	finished := make(chan reply, 1)
	go func() {
		output, err := install()
		finished <- reply{output, err}
	}()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case result := <-finished:
			return result.output, result.err
		case <-ctx.Done():
			result := <-finished
			return result.output, result.err
		case <-ticker.C:
			inspect, cancel := context.WithTimeout(ctx, time.Second)
			front := s.installConfirmationInFront(inspect)
			cancel()
			if front {
				report(protocol.InstallAndroidConfirm)
				result := <-finished
				return result.output, result.err
			}
		}
	}
}

func (s *Session) installConfirmationInFront(ctx context.Context) bool {
	// A few Android builds report focus under display state, not the window listing.
	for _, section := range []string{"displays", "windows"} {
		window, err := s.command(ctx, hierarchyLimit, time.Second, "shell", "dumpsys", "window", section)
		if err != nil {
			return false
		}
		if focusedWindow.Match(window) {
			return installerInFront(window)
		}
	}
	return false
}

func installerInFront(window []byte) bool {
	focus := focusedWindow.FindAllSubmatch(window, -1)
	if len(focus) != 1 {
		return false
	}
	pkg, activity, ok := strings.Cut(string(focus[0][1]), "/")
	if !ok {
		return false
	}
	switch pkg {
	case "com.android.packageinstaller", "com.google.android.packageinstaller", "com.miui.packageinstaller",
		"com.oplus.packageinstaller", "com.coloros.packageinstaller":
		return true
	case "com.miui.securitycenter":
		return strings.Contains(activity, "AdbInstall")
	}
	return false
}

func apkInstallCancelled(output []byte) bool {
	for _, line := range strings.Split(strings.ToLower(string(output)), "\n") {
		for _, code := range []string{"failure [install_failed_user_restricted:", "failure [install_failed_aborted:"} {
			_, reason, ok := strings.Cut(line, code)
			if !ok {
				continue
			}
			reason, _, ok = strings.Cut(reason, "]")
			if !ok {
				continue
			}
			switch strings.TrimSpace(reason) {
			case "install canceled by user", "install cancelled by user", "user rejected permissions", "user canceled", "user cancelled", "user declined installation":
				return true
			}
		}
	}
	return false
}

func approvedLink(raw string, allowedOrigins []string) bool {
	if len(raw) == 0 || len(raw) > 4096 || strings.ContainsRune(raw, '\\') ||
		strings.ContainsFunc(raw, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil ||
		parsed.Opaque != "" || strings.ContainsRune(raw, '#') {
		return false
	}
	origin := "https://" + strings.ToLower(parsed.Host)
	return slices.Contains(allowedOrigins, origin)
}

// OpenDownload launches the phone's normal HTTPS UI. The caller watches for a
// matching installed build and owns the human confirmation deadline.
func (s *Session) OpenDownload(ctx context.Context, raw string, allowedOrigins []string) error {
	if !approvedLink(raw, allowedOrigins) {
		return ErrAPKVerification
	}
	if err := s.Verify(ctx); err != nil {
		return err
	}
	quoted := "'" + strings.ReplaceAll(raw, "'", "'\\''") + "'"
	output, err := s.command(ctx, smallLimit, 15*time.Second, "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", quoted)
	if err != nil {
		return err
	}
	if !installStatus(output, "Status: ok") {
		return errors.New("Android could not open the approved download link")
	}
	return s.Verify(ctx)
}
