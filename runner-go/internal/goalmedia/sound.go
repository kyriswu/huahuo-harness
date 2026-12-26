package goalmedia

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
)

func Play(ctx context.Context, dir string, index int) error {
	if index < 0 || index > 2 {
		return invalid
	}
	file := filepath.Join(dir, string("ABC"[index])+".wav")
	data, err := os.ReadFile(file)
	if err != nil || !bytes.Equal(data, tone(index)) {
		return invalid
	}
	return exec.CommandContext(ctx, "/usr/bin/afplay", file).Run()
}

// Only the local meter gets PCM. No recordings are persisted or sent to the
// planner. The caller must prove the input route and the playback identity.
func Listen(ctx context.Context, seconds int, trigger func() error) (Playback, error) {
	if seconds < 2 || seconds > 60 {
		return Playback{}, invalid
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(seconds+5)*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/opt/homebrew/bin/ffmpeg", "-loglevel", "error", "-f", "avfoundation", "-i", ":0", "-t", strconv.Itoa(seconds), "-ac", "1", "-ar", "16000", "-f", "s16le", "-")
	var data bytes.Buffer
	cmd.Stdout = &data
	if err := cmd.Start(); err != nil {
		return Playback{}, err
	}
	select {
	case <-ctx.Done():
		_ = cmd.Wait()
		return Playback{}, ctx.Err()
	case <-time.After(time.Second):
	}
	if err := trigger(); err != nil {
		cancel()
		_ = cmd.Wait()
		return Playback{}, err
	}
	if err := cmd.Wait(); err != nil {
		return Playback{}, err
	}
	if data.Len() < rate*2 {
		return Playback{}, errors.New("没有有效的观察端采样")
	}
	header := tone(0)[:44]
	binary.LittleEndian.PutUint32(header[4:], uint32(data.Len()+36))
	binary.LittleEndian.PutUint32(header[40:], uint32(data.Len()))
	return VerifyPlayback(append(header, data.Bytes()...))
}

func Calibrate(ctx context.Context, dir string) (Playback, error) {
	return Listen(ctx, 6, func() error {
		for i := 0; i < 3; i++ {
			if err := Play(ctx, dir, i); err != nil {
				return err
			}
			if i < 2 {
				time.Sleep(250 * time.Millisecond)
			}
		}
		return nil
	})
}
