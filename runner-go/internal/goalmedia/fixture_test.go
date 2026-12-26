package goalmedia

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func TestFixtureIdentityAndCleanup(t *testing.T) {
	root := t.TempDir()
	tag := "QA12345678"
	dir, err := Create(root, tag)
	if err != nil {
		t.Fatal(err)
	}
	image, err := os.ReadFile(filepath.Join(dir, tag+".png"))
	if err != nil || !MatchesThumbnail(tag, image) || MatchesThumbnail("QA00000001", image) {
		t.Fatal("image identity")
	}
	if !RegisteredImage(root, tag) || RegisteredImage(root, "../other") || RegisteredImage(root, "QA00000001") {
		t.Fatal("fixture registration")
	}
	if _, err := Create(root, tag); err == nil {
		t.Fatal("overwrote existing fixture")
	}
	extra := filepath.Join(dir, "other.png")
	if err := os.WriteFile(extra, []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Cleanup(root, tag); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(extra); err != nil {
		t.Fatal(err)
	}
	if _, err := Create(root, "../other"); err == nil {
		t.Fatal("invalid path")
	}
}

func TestPlaybackMatchesOnlyUnpausedMarkers(t *testing.T) {
	for _, sequence := range []string{"AC", "ABC", "A", "CA", "CC", ""} {
		audio := append([]byte(nil), tone(0)[:44]...)
		for _, label := range sequence {
			audio = append(audio, tone(int(label - 'A'))[44:]...)
			audio = append(audio, make([]byte, window*6)...)
		}
		if sequence == "" {
			audio = append(audio, make([]byte, window*6)...)
		}
		binary.LittleEndian.PutUint32(audio[4:], uint32(len(audio)-8))
		binary.LittleEndian.PutUint32(audio[40:], uint32(len(audio)-44))
		result, err := VerifyPlayback(audio)
		if err != nil || result.Markers != sequence || result.Verified != (sequence == "AC") {
			t.Fatal(result, err)
		}
	}
}
