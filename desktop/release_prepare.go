//go:build darwin && cgo

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

func runPrepareDesktopRelease(mode string, args []string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	if mode == "--prepare-preview" {
		if len(args) != 4 || args[0] == "" {
			return errors.New("usage: --prepare-preview DATA_DIR ARCH VERSION PKG_PATH")
		}
		root := os.Getenv("HARNESS_DESKTOP_RELEASE_DIR")
		if root == "" {
			root = filepath.Join(args[0], "desktop-previews")
		}
		if err := os.MkdirAll(root, 0755); err != nil {
			return err
		}
		previewDir, err := openReleasePath(root, true)
		if err != nil {
			return err
		}
		defer previewDir.Close()
		name := fmt.Sprintf("HuahuoRunner-%s-preview-macos-%s.pkg", args[2], args[1])
		return stageDesktopPackage(ctx, root, args[1], args[2], args[3], name, func(ctx context.Context, path string, r desktopRelease) error {
			return verifyDesktopPayload(ctx, path, r, true)
		})
	}
	if mode != "--prepare-release" || len(args) != 5 {
		return errors.New("usage: --prepare-release RELEASE_DIR ARCH VERSION PKG_PATH TEAM_ID")
	}
	return prepareDesktopRelease(ctx, args[0], args[1], args[2], args[3], args[4], verifyStapledDesktopPackage)
}

func verifyStapledDesktopPackage(ctx context.Context, path, team string, release desktopRelease) error {
	if err := verifyDesktopPackage(ctx, path, team, release); err != nil {
		return err
	}
	if _, err := updateToolOutput(ctx, "/usr/bin/xcrun", "stapler", "validate", path); err != nil {
		return errors.New("the package does not have a valid stapled notarization ticket")
	}
	return nil
}

type latestDesktopRelease struct {
	Version string `json:"version"`
	Preview bool   `json:"preview,omitempty"`
}

func prepareDesktopRelease(ctx context.Context, root, arch, version, source, team string,
	verify func(context.Context, string, string, desktopRelease) error) error {
	if !updateTeamIDPattern.MatchString(team) {
		return errors.New("invalid release Team ID")
	}
	name := fmt.Sprintf("HuahuoRunner-%s-macos-%s.pkg", version, arch)
	return stageDesktopPackage(ctx, root, arch, version, source, name, func(ctx context.Context, path string, r desktopRelease) error {
		return verify(ctx, path, team, r)
	})
}

func stageDesktopPackage(ctx context.Context, root, arch, version, source, name string,
	verify func(context.Context, string, desktopRelease) error) error {
	if root == "" || (arch != "arm64" && arch != "amd64") || !updateVersionPattern.MatchString(version) {
		return errors.New("invalid release directory, architecture, version or Team ID")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0755); err != nil {
		return err
	}
	archDir := filepath.Join(root, arch)
	if err := os.Mkdir(archDir, 0755); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	dir, err := openReleasePath(archDir, true)
	if err != nil {
		return err
	}
	defer dir.Close()
	// Serialise release and latest updates, with no stale lock after a crash.
	if err := syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("cannot lock the architecture release directory: %w", err)
	}
	head := latestDesktopRelease{Version: version, Preview: strings.Contains(name, "-preview-macos-")}
	slot := version
	if head.Preview {
		slot += "-preview"
	}
	latestPath := filepath.Join(archDir, "latest.json")
	var previous latestDesktopRelease
	if err := readReleaseJSON(latestPath, &previous); !errors.Is(err, os.ErrNotExist) {
		if err != nil || !updateVersionPattern.MatchString(previous.Version) {
			return errors.New("existing release pointer is invalid")
		}
		if previous.Version == version && !previous.Preview && head.Preview {
			var legacy desktopRelease
			if err := readReleaseJSON(filepath.Join(archDir, version, "manifest.json"), &legacy); err != nil || legacy.Filename != name {
				return errors.New("cannot replace a signed release with a preview at the same version")
			}
		}
		if desktopVersionNewer(previous.Version, version) {
			return errors.New("latest already points to a newer release")
		}
	}

	stage, err := os.MkdirTemp(archDir, ".prepare-release-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	manifest := desktopRelease{Arch: arch, Version: version, Filename: name}
	artifact := filepath.Join(stage, manifest.Filename)
	if err := stageReleasePackage(source, artifact, &manifest); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := verify(ctx, artifact, manifest); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	versionDir := filepath.Join(archDir, slot)
	if _, err := os.Lstat(versionDir); err == nil {
		if err := matchPublishedRelease(versionDir, manifest); err != nil {
			return err
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if err := publishReleaseDirectory(stage, versionDir, manifest); err != nil {
			return err
		}
		if err := dir.Sync(); err != nil {
			return err
		}
	} else {
		return err
	}
	if previous == head {
		return prunePublishedPackages(dir, slot, arch)
	}
	temp, err := os.CreateTemp(archDir, ".latest-")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if err := writeReleaseJSON(temp, head); err != nil {
		return err
	}
	if err := os.Rename(temp.Name(), latestPath); err != nil {
		return err
	}
	if err := dir.Sync(); err != nil {
		return err
	}
	return prunePublishedPackages(dir, slot, arch)
}

var stagingEntry = regexp.MustCompile(`^\.(prepare-release|latest)-[0-9]+$`)

// The new pointer is durable before retiring old files. An in-flight HTTP
// download retains its open descriptor after the old pathname is unlinked.
func prunePublishedPackages(dir *os.File, keep, arch string) error {
	entries, err := os.ReadDir(dir.Name())
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		path := filepath.Join(dir.Name(), name)
		if name == keep {
			continue
		}
		if stagingEntry.MatchString(name) {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
			continue
		}
		version := strings.TrimSuffix(name, "-preview")
		if !entry.IsDir() || !updateVersionPattern.MatchString(version) {
			continue
		}
		var manifest desktopRelease
		if readReleaseJSON(filepath.Join(path, "manifest.json"), &manifest) != nil || manifest.Arch != arch || manifest.Version != version {
			continue
		}
		signed := fmt.Sprintf("HuahuoRunner-%s-macos-%s.pkg", version, arch)
		preview := fmt.Sprintf("HuahuoRunner-%s-preview-macos-%s.pkg", version, arch)
		if manifest.Filename != signed && manifest.Filename != preview {
			continue
		}
		contents, err := os.ReadDir(path)
		if err != nil {
			return err
		}
		if len(contents) != 2 {
			continue
		}
		recognized := true
		for _, item := range contents {
			if !item.Type().IsRegular() || (item.Name() != "manifest.json" && item.Name() != manifest.Filename) {
				recognized = false
			}
		}
		if recognized {
			// Renaming first also makes interrupted deletion recoverable.
			trash, err := os.MkdirTemp(dir.Name(), ".prepare-release-")
			if err != nil {
				return err
			}
			if err := os.Rename(path, filepath.Join(trash, "retired")); err != nil {
				return err
			}
			if err := os.RemoveAll(trash); err != nil {
				return err
			}
		}
	}
	return dir.Sync()
}

func stageReleasePackage(source, target string, manifest *desktopRelease) error {
	input, err := openReleasePath(source, false)
	if err != nil {
		return err
	}
	defer input.Close()
	var magic [4]byte
	if _, err := io.ReadFull(input, magic[:]); err != nil || string(magic[:]) != "xar!" {
		return errors.New("source is not a flat macOS package")
	}
	if _, err := input.Seek(0, io.SeekStart); err != nil {
		return err
	}
	output, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if err != nil {
		return err
	}
	hash := sha256.New()
	manifest.Size, err = io.Copy(io.MultiWriter(output, hash), io.LimitReader(input, desktopReleaseMaxBytes+1))
	if err != nil || manifest.Size < 5 || manifest.Size > desktopReleaseMaxBytes {
		output.Close()
		return errors.New("cannot copy package or package exceeds the release size limit")
	}
	manifest.SHA256 = hex.EncodeToString(hash.Sum(nil))
	return errors.Join(output.Chmod(0644), output.Sync(), output.Close())
}

func publishReleaseDirectory(stage, target string, manifest desktopRelease) error {
	file, err := os.OpenFile(filepath.Join(stage, "manifest.json"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if err != nil {
		return err
	}
	if err := writeReleaseJSON(file, manifest); err != nil {
		return err
	}
	if err := os.Chmod(stage, 0755); err != nil {
		return err
	}
	dir, err := os.Open(stage)
	if err != nil {
		return err
	}
	if err := errors.Join(dir.Sync(), dir.Close()); err != nil {
		return err
	}
	return os.Rename(stage, target)
}

func matchPublishedRelease(path string, manifest desktopRelease) error {
	dir, err := openReleasePath(path, true)
	if err != nil {
		return err
	}
	defer dir.Close()
	var recorded desktopRelease
	if err := readReleaseJSON(filepath.Join(path, "manifest.json"), &recorded); err != nil || recorded != manifest {
		return errors.New("published release already exists with different or invalid metadata")
	}
	file, err := openReleasePath(filepath.Join(path, manifest.Filename), false)
	if err != nil {
		return err
	}
	defer file.Close()
	return copyUpdatePackage(io.Discard, file, manifest)
}

func openReleasePath(path string, directory bool) (*os.File, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if (directory && !info.IsDir()) || (!directory && !info.Mode().IsRegular()) {
		return nil, errors.New("release path must be a regular file or directory")
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), path)
	if opened, err := file.Stat(); err != nil || !os.SameFile(info, opened) {
		file.Close()
		return nil, errors.New("release path changed while opening")
	}
	return file, nil
}

func readReleaseJSON(path string, target any) error {
	file, err := openReleasePath(path, false)
	if err != nil {
		return err
	}
	defer file.Close()
	const limit = 4096
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || len(raw) > limit {
		return errors.New("invalid release metadata")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.New("invalid data after release metadata")
	}
	return nil
}

func writeReleaseJSON(file *os.File, value any) error {
	err := json.NewEncoder(file).Encode(value)
	if err == nil {
		err = file.Chmod(0644)
	}
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}
