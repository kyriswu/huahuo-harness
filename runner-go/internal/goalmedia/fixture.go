package goalmedia

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"regexp"
)

var tagFormat = regexp.MustCompile("^QA[a-f0-9]{8}$")
var invalid = errors.New("测试素材标记或内容不匹配")

// A test image is identified by its pixels, even after the picker changes
// the filename or re-encodes the thumbnail. Ignore badges in the corners.
func pattern(tag string) [64]bool {
	hash := sha256.Sum256([]byte("harness-photo:" + tag))
	var bits [64]bool
	for i := range bits {
		bits[i] = hash[i/8]&(1<<(i%8)) != 0
	}
	return bits
}

func imageBytes(tag string) ([]byte, error) {
	img := image.NewGray(image.Rect(0, 0, 640, 640))
	bits := pattern(tag)
	for y := 0; y < 640; y++ {
		for x := 0; x < 640; x++ {
			if bits[y/80*8+x/80] {
				img.SetGray(x, y, color.Gray{Y: 255})
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func MatchesThumbnail(tag string, data []byte) bool {
	if !tagFormat.MatchString(tag) || len(data) > 2<<20 {
		return false
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width < 48 || cfg.Width != cfg.Height || cfg.Width > 2048 {
		return false
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return false
	}
	bits := pattern(tag)
	for i, white := range bits {
		x, y := i%8, i/8
		if (x < 2 || x >= 6) && (y < 2 || y >= 6) {
			continue
		}
		for _, dx := range []int{3, 5} {
			for _, dy := range []int{3, 5} {
				v := color.GrayModel.Convert(img.At((x*8+dx)*cfg.Width/64, (y*8+dy)*cfg.Height/64)).(color.Gray).Y
				if white && v < 196 || !white && v > 59 {
					return false
				}
			}
		}
	}
	return true
}

type Manifest struct {
	Tag    string            `json:"tag"`
	SHA256 map[string]string `json:"sha256"`
}

func Create(root, tag string) (string, error) {
	if !tagFormat.MatchString(tag) {
		return "", invalid
	}
	img, err := imageBytes(tag)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, tag)
	if err := os.Mkdir(dir, 0700); err != nil {
		return "", err
	}
	manifest := Manifest{Tag: tag, SHA256: map[string]string{}}
	files := map[string][]byte{tag + ".png": img, tag + ".txt": []byte("Harness test " + tag + "\n")}
	for i, label := range []string{"A", "B", "C"} {
		files[label+".wav"] = tone(i)
	}
	for name, b := range files {
		if err := os.WriteFile(filepath.Join(dir, name), b, 0600); err != nil {
			return "", err
		}
		manifest.SHA256[name] = fmt.Sprintf("%x", sha256.Sum256(b))
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return "", err
	}
	return dir, os.WriteFile(filepath.Join(dir, "manifest.json"), data, 0600)
}

// Only remove a complete set of unmodified assets. Leave additional files,
// including a captured replay, outside the cleanup set.
func Cleanup(root, tag string) error {
	if !tagFormat.MatchString(tag) {
		return invalid
	}
	dir := filepath.Join(root, tag)
	if d, e := os.Lstat(dir); e != nil || !d.IsDir() {
		return invalid
	}
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return err
	}
	var manifest Manifest
	if json.Unmarshal(raw, &manifest) != nil || manifest.Tag != tag || len(manifest.SHA256) != 5 {
		return invalid
	}
	names := []string{tag + ".png", tag + ".txt", "A.wav", "B.wav", "C.wav"}
	for _, name := range names {
		path := filepath.Join(dir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 2<<20 {
			return invalid
		}
		data, err := os.ReadFile(path)
		if err != nil || manifest.SHA256[name] != fmt.Sprintf("%x", sha256.Sum256(data)) {
			return invalid
		}
	}
	for _, name := range names {
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			return err
		}
	}
	return os.Remove(filepath.Join(dir, "manifest.json"))
}

// Validate the workbench copy before granting a run access to the matching
// thumbnail. The specimen identifier is independent of the mission tag.
func RegisteredImage(root, tag string) bool {
	if !filepath.IsAbs(root) || !tagFormat.MatchString(tag) {
		return false
	}
	dir := filepath.Join(root, tag)
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	for _, name := range []string{"manifest.json", tag + ".png"} {
		info, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || !info.Mode().IsRegular() || info.Size() > 2<<20 {
			return false
		}
	}
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	var m Manifest
	if err != nil || json.Unmarshal(raw, &m) != nil || m.Tag != tag {
		return false
	}
	data, err := os.ReadFile(filepath.Join(dir, tag+".png"))
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != m.SHA256[tag+".png"] {
		return false
	}
	expected, err := imageBytes(tag)
	return err == nil && bytes.Equal(data, expected)
}
