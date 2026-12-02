//go:build darwin && cgo

package main

import (
	"context"
	"crypto/rand"
	"debug/macho"
	"encoding/json"
	"errors"
	"fmt"
	"huahuo.dev/harness/runner/macpkg"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"syscall"

	"golang.org/x/sys/unix"
)

const selfUpdateApp = "花火 Runner.app"
const selfUpdateBinary = "Contents/MacOS/HuahuoRunner"

var selfUpdateIDPattern = regexp.MustCompile(`^[A-Z2-7]{26,64}$`)

// Trust the account database, not a HOME supplied to the updater process.
func selfUpdateHome() (string, error) {
	account, err := user.Current()
	if err != nil {
		return "", err
	}
	return account.HomeDir, nil
}

func selfUpdateEligible(executable string) bool {
	home, err := selfUpdateHome()
	return err == nil && selfUpdateLocation(home, executable) == nil
}

func selfUpdateLocation(home, executable string) error {
	parent := filepath.Join(home, "Applications")
	installed := filepath.Join(parent, selfUpdateApp)
	if !filepath.IsAbs(home) || executable != filepath.Join(installed, selfUpdateBinary) {
		return errors.New("仅用户 Applications 中安装的花火 Runner 支持自动替换。")
	}
	canonical, err := filepath.EvalSymlinks(executable)
	if err != nil || canonical != executable {
		return errors.New("Runner 实际安装路径不符合用户安装要求。")
	}
	for _, p := range []string{home, parent, installed} {
		info, err := os.Lstat(p)
		if err != nil || !selfOwnedDirectory(info) {
			return errors.New("Runner 安装目录不属于当前用户，或目录权限不适合自动更新。")
		}
	}
	return nil
}

func selfOwnedDirectory(info fs.FileInfo) bool {
	return info != nil && info.IsDir() && info.Mode().Perm()&0722 == 0700 && info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid())
}

type selfUpdateFileID struct {
	Dev int32
	Ino uint64
}

func selfUpdateIdentity(info fs.FileInfo) selfUpdateFileID {
	stat := info.Sys().(*syscall.Stat_t)
	return selfUpdateFileID{stat.Dev, stat.Ino}
}
func selfDirectoryID(path string) (selfUpdateFileID, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return selfUpdateFileID{}, err
	}
	if !selfOwnedDirectory(info) {
		return selfUpdateFileID{}, errors.New("更新目录所有者或权限已变化。")
	}
	return selfUpdateIdentity(info), nil
}

type selfUpdateRecord struct {
	Team, OldVersion, NewVersion, Arch string
	Installed, Candidate               selfUpdateFileID
}

type selfUpdateTransaction struct {
	id, parent   string
	area         selfUpdateFileID
	record       selfUpdateRecord
	verifyBundle func(context.Context, string, string, string, string) error
}

func (t *selfUpdateTransaction) ID() string { return t.id }
func (t *selfUpdateTransaction) Executable() string {
	return filepath.Join(t.parent, selfUpdateApp, selfUpdateBinary)
}
func (t *selfUpdateTransaction) stage() string {
	return filepath.Join(t.parent, ".huahuo-update-"+t.id)
}
func (t *selfUpdateTransaction) candidate() string { return filepath.Join(t.stage(), selfUpdateApp) }

func selfRequirement(team string) string {
	return fmt.Sprintf(`=anchor apple generic and identifier "%s" and certificate leaf[subject.OU] = "%s" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`, desktopAppID, team)
}

func verifySelfProcess(ctx context.Context, team string) error {
	if !updateTeamIDPattern.MatchString(team) {
		return errors.New("无效的更新团队标识。")
	}
	if _, err := updateToolOutput(ctx, "/usr/bin/codesign", "--verify", "-R", selfRequirement(team), fmt.Sprintf("+%d", os.Getpid())); err != nil {
		return errors.New("正在运行的 Runner 与更新团队的 Developer ID 不匹配。")
	}
	return nil
}

func verifySelfBundle(ctx context.Context, path, version, arch, team string) error {
	// These packages contain plain resources and executables. Reject redirected or shared
	// children and ownership/permissions that would prevent safe rollback and cleanup.
	if err := filepath.WalkDir(path, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		st := info.Sys().(*syscall.Stat_t)
		if st.Uid != uint32(os.Geteuid()) || info.Mode().Perm()&0022 != 0 || (!selfOwnedDirectory(info) && !(info.Mode().IsRegular() && st.Nlink == 1)) {
			return errors.New("Runner 包含不支持的文件类型、链接或权限。")
		}
		return nil
	}); err != nil {
		return err
	}
	return validateSelfIdentity(ctx, path, team, version, arch)
}

func validateInstalledUpdate(ctx context.Context, bundlePath, teamID string, release desktopRelease) error {
	home, err := selfUpdateHome()
	if err != nil {
		return err
	}
	system := filepath.Join("/Applications", selfUpdateApp)
	personal := filepath.Join(home, "Applications", selfUpdateApp)
	if bundlePath != system && bundlePath != personal {
		return errors.New("Runner 不在标准安装目录。")
	}
	binary := filepath.Join(bundlePath, selfUpdateBinary)
	canonical, err := filepath.EvalSymlinks(binary)
	if err != nil || canonical != binary {
		return errors.New("Runner 安装位置无效。")
	}
	return validateSelfIdentity(ctx, bundlePath, teamID, release.Version, release.Arch)
}

func validateSelfIdentity(ctx context.Context, path, team, version, arch string) error {
	if !updateVersionPattern.MatchString(version) || !updateTeamIDPattern.MatchString(team) {
		return errors.New("更新版本或团队无效。")
	}
	var info struct{ CFBundleIdentifier, CFBundleVersion, CFBundleShortVersionString, CFBundleExecutable, CFBundlePackageType string }
	raw, err := updateToolOutput(ctx, "/usr/bin/plutil", "-convert", "json", "-o", "-", "--", filepath.Join(path, "Contents/Info.plist"))
	if err != nil || json.Unmarshal(raw, &info) != nil || info.CFBundleIdentifier != desktopAppID || info.CFBundleVersion != version || info.CFBundleShortVersionString != version || info.CFBundleExecutable != "HuahuoRunner" || info.CFBundlePackageType != "APPL" {
		return errors.New("Runner 的应用标识、可执行文件或版本不匹配。")
	}
	binary := filepath.Join(path, selfUpdateBinary)
	image, err := macho.Open(binary)
	if err != nil {
		return errors.New("无法检查 Runner 的程序架构。")
	}
	cpu := image.Cpu
	image.Close()
	if !(arch == "arm64" && cpu == macho.CpuArm64 || arch == "amd64" && cpu == macho.CpuAmd64) {
		return errors.New("Runner 程序架构不匹配。")
	}
	if _, err := updateToolOutput(ctx, "/usr/bin/codesign", "--verify", "--deep", "--strict", path); err != nil {
		return errors.New("Runner 应用代码完整性校验失败。")
	}
	if _, err := updateToolOutput(ctx, "/usr/bin/codesign", "--verify", "--strict", "-R", selfRequirement(team), path); err != nil {
		return errors.New("Runner 应用没有匹配的 Developer ID Application 签名。")
	}
	return nil
}

func prepareSelfUpdate(ctx context.Context, executable, currentVersion string, staged *stagedDesktopRelease) (*selfUpdateTransaction, error) {
	home, err := selfUpdateHome()
	if err != nil {
		return nil, err
	}
	if err := selfUpdateLocation(home, executable); err != nil {
		return nil, err
	}
	if staged == nil || !updateVersionPattern.MatchString(currentVersion) || !updateVersionPattern.MatchString(staged.release.Version) || !desktopVersionNewer(staged.release.Version, currentVersion) || staged.release.Arch != runtime.GOARCH || !updateSHA256Pattern.MatchString(staged.release.SHA256) || staged.release.Size < 5 || staged.release.Size > desktopReleaseMaxBytes {
		return nil, errors.New("不能为此版本准备原地更新。")
	}
	if err := verifySelfProcess(ctx, staged.source.teamID); err != nil {
		return nil, err
	}
	parent := filepath.Join(home, "Applications")
	installed := filepath.Join(parent, selfUpdateApp)
	if err := verifySelfBundle(ctx, installed, currentVersion, staged.release.Arch, staged.source.teamID); err != nil {
		return nil, err
	}
	old, err := selfDirectoryID(installed)
	if err != nil {
		return nil, err
	}
	t := &selfUpdateTransaction{id: rand.Text(), parent: parent, verifyBundle: verifySelfBundle, record: selfUpdateRecord{Team: staged.source.teamID, OldVersion: currentVersion, NewVersion: staged.release.Version, Arch: staged.release.Arch, Installed: old}}
	if err := os.Mkdir(t.stage(), 0700); err != nil {
		return nil, err
	}
	completed := false
	defer func() {
		if !completed {
			_ = os.RemoveAll(t.stage())
		}
	}()
	t.area, err = selfDirectoryID(t.stage())
	if err != nil {
		return nil, err
	}
	// Take a private snapshot so pkgutil expands precisely the bytes it authenticated.
	pkg := filepath.Join(t.stage(), "release.pkg")
	if err := copySelfPackage(staged.path, pkg, staged.release); err != nil {
		return nil, err
	}
	if err := verifyDesktopEnvelope(ctx, pkg, t.record.Team); err != nil {
		return nil, err
	}
	expanded := filepath.Join(t.stage(), "expanded")
	bundle, err := expandDesktopPayload(ctx, pkg, expanded, staged.release)
	if err != nil {
		return nil, err
	}
	if err := os.Rename(bundle, t.candidate()); err != nil {
		return nil, err
	}
	if err := verifySelfBundle(ctx, t.candidate(), t.record.NewVersion, t.record.Arch, t.record.Team); err != nil {
		return nil, err
	}
	if t.record.Candidate, err = selfDirectoryID(t.candidate()); err != nil {
		return nil, err
	}
	if err := t.record.validate(); err != nil {
		return nil, err
	}
	if err := os.RemoveAll(expanded); err != nil {
		return nil, err
	}
	if err := os.Remove(pkg); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(t.stage(), "transaction.json"), os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	err = json.NewEncoder(file).Encode(t.record)
	if err == nil {
		err = file.Sync()
	}
	if err = errors.Join(err, file.Close()); err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	completed = true
	return t, nil
}

func copySelfPackage(from, to string, release desktopRelease) error {
	source, err := openReleasePath(from, false)
	if err != nil {
		return err
	}
	defer source.Close()
	file, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	err = copyUpdatePackage(file, source, release)
	return errors.Join(err, file.Close())
}
func checkSelfPayload(dir string) error { return macpkg.CheckLegacyPayload(dir) }

func (r selfUpdateRecord) validate() error {
	if !updateTeamIDPattern.MatchString(r.Team) || !updateVersionPattern.MatchString(r.OldVersion) || !updateVersionPattern.MatchString(r.NewVersion) || !desktopVersionNewer(r.NewVersion, r.OldVersion) || r.Arch != runtime.GOARCH || r.Installed.Dev != r.Candidate.Dev || r.Installed.Ino == 0 || r.Candidate.Ino == 0 || r.Installed == r.Candidate {
		return errors.New("更新交接信息与本机不匹配。")
	}
	return nil
}

func openSelfUpdate(ctx context.Context, id string) (*selfUpdateTransaction, error) {
	if !selfUpdateIDPattern.MatchString(id) {
		return nil, errors.New("无效的更新事务标识。")
	}
	home, err := selfUpdateHome()
	if err != nil {
		return nil, err
	}
	t := &selfUpdateTransaction{id: id, parent: filepath.Join(home, "Applications"), verifyBundle: verifySelfBundle}
	if err := selfUpdateLocation(home, t.Executable()); err != nil {
		return nil, err
	}
	stage, err := os.Lstat(t.stage())
	if err != nil || !selfOwnedDirectory(stage) || stage.Mode().Perm() != 0700 {
		return nil, errors.New("未找到本用户的私有更新事务。")
	}
	t.area = selfUpdateIdentity(stage)
	if err := readReleaseJSON(filepath.Join(t.stage(), "transaction.json"), &t.record); err != nil {
		return nil, err
	}
	if err := t.record.validate(); err != nil {
		return nil, err
	}
	if err := verifySelfProcess(ctx, t.record.Team); err != nil {
		return nil, err
	}
	err = t.withLock(func(_ *os.File, _ *os.File, swapped bool) error { return t.verifyPair(ctx, swapped) })
	if err != nil {
		return nil, err
	}
	return t, nil
}

func (t *selfUpdateTransaction) verifyPair(ctx context.Context, swapped bool) error {
	installedVersion, candidateVersion := t.record.OldVersion, t.record.NewVersion
	if swapped {
		installedVersion, candidateVersion = candidateVersion, installedVersion
	}
	if err := t.verifyBundle(ctx, filepath.Join(t.parent, selfUpdateApp), installedVersion, t.record.Arch, t.record.Team); err != nil {
		return err
	}
	return t.verifyBundle(ctx, t.candidate(), candidateVersion, t.record.Arch, t.record.Team)
}

// A lock on the stable parent serializes the identity check and exchange even
// when two independently prepared updates target the same installation.
func (t *selfUpdateTransaction) withLock(action func(*os.File, *os.File, bool) error) error {
	parent, err := openReleasePath(t.parent, true)
	if err != nil {
		return err
	}
	defer parent.Close()
	if err := unix.Flock(int(parent.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return err
	}
	defer unix.Flock(int(parent.Fd()), unix.LOCK_UN)
	stage, err := openReleasePath(t.stage(), true)
	if err != nil {
		return err
	}
	defer stage.Close()
	info, err := stage.Stat()
	if err != nil || selfUpdateIdentity(info) != t.area || info.Mode().Perm() != 0700 {
		return errors.New("更新暂存目录已变化。")
	}
	readID := func(dir *os.File) (selfUpdateFileID, error) {
		var st unix.Stat_t
		err := unix.Fstatat(int(dir.Fd()), selfUpdateApp, &st, unix.AT_SYMLINK_NOFOLLOW)
		if err != nil {
			return selfUpdateFileID{}, err
		}
		if st.Mode&unix.S_IFMT != unix.S_IFDIR {
			return selfUpdateFileID{}, errors.New("更新目标不是应用目录。")
		}
		return selfUpdateFileID{st.Dev, st.Ino}, nil
	}
	installed, err := readID(parent)
	if err != nil {
		return err
	}
	candidate, err := readID(stage)
	if err != nil {
		return err
	}
	switch {
	case installed == t.record.Installed && candidate == t.record.Candidate:
		return action(parent, stage, false)
	case installed == t.record.Candidate && candidate == t.record.Installed:
		return action(parent, stage, true)
	default:
		return errors.New("Runner 安装已变化，已保留现状。")
	}
}

func selfExchange(parent, stage *os.File) error {
	return unix.RenameatxNp(int(parent.Fd()), selfUpdateApp, int(stage.Fd()), selfUpdateApp, unix.RENAME_SWAP)
}
func (t *selfUpdateTransaction) Swap() error {
	return t.withLock(func(parent, stage *os.File, swapped bool) error {
		if swapped {
			return nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), desktopUpdateTimeout)
		defer cancel()
		if err := t.verifyPair(ctx, false); err != nil {
			return err
		}
		return selfExchange(parent, stage)
	})
}
func (t *selfUpdateTransaction) Rollback() error {
	return t.withLock(func(parent, stage *os.File, swapped bool) error {
		if swapped {
			ctx, cancel := context.WithTimeout(context.Background(), desktopUpdateTimeout)
			defer cancel()
			if err := t.verifyBundle(ctx, t.candidate(), t.record.OldVersion, t.record.Arch, t.record.Team); err != nil {
				return err
			}
			if err := selfExchange(parent, stage); err != nil {
				return err
			}
		}
		return os.RemoveAll(t.stage())
	})
}
func (t *selfUpdateTransaction) Commit() error {
	return t.withLock(func(_ *os.File, _ *os.File, swapped bool) error {
		if !swapped {
			return errors.New("Runner 更新尚未交换。")
		}
		return os.RemoveAll(t.stage())
	})
}

// The file remains after exit. Only the kernel lock denotes a live handoff.
func selfHandoffFile(parent string, create bool) (*os.File, error) {
	flags := unix.O_RDWR | unix.O_NOFOLLOW | unix.O_CLOEXEC | unix.O_NONBLOCK
	if create {
		flags |= unix.O_CREAT
	}
	path := filepath.Join(parent, ".huahuo-runner-update.lock")
	fd, err := unix.Open(path, flags, 0600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		f.Close()
		return nil, errors.New("更新交接锁无效。")
	}
	return f, nil
}
func lockSelfUpdateHandoff(executable string) (*os.File, error) {
	home, err := selfUpdateHome()
	if err != nil {
		return nil, err
	}
	if err := selfUpdateLocation(home, executable); err != nil {
		return nil, err
	}
	return selfHandoffLock(filepath.Join(home, "Applications"))
}
func selfHandoffLock(parent string) (*os.File, error) {
	file, err := selfHandoffFile(parent, true)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}
func selfUpdateHandoffActive(executable string) bool {
	home, err := selfUpdateHome()
	if err != nil || selfUpdateLocation(home, executable) != nil {
		return false
	}
	return selfHandoffHeld(filepath.Join(home, "Applications"))
}
func selfHandoffHeld(parent string) bool {
	file, err := selfHandoffFile(parent, false)
	if err != nil {
		return false
	}
	defer file.Close()
	err = unix.Flock(int(file.Fd()), unix.LOCK_SH|unix.LOCK_NB)
	return errors.Is(err, unix.EWOULDBLOCK)
}
