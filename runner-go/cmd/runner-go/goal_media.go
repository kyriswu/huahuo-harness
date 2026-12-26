package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"huahuo.dev/harness/runner/internal/goalmedia"
)

func goalMediaCommand(args []string) error {
	if len(args) != 3 || !filepath.IsAbs(args[1]) {
		return errors.New("usage: goal-media {create|cleanup|verify|calibrate} ABSOLUTE_PATH TAG_OR_REPLAY")
	}
	switch args[0] {
	case "create":
		dir, err := goalmedia.Create(args[1], args[2])
		if err == nil {
			fmt.Println(dir)
		}
		return err
	case "cleanup":
		return goalmedia.Cleanup(args[1], args[2])
	case "calibrate":
		if filepath.Base(args[2]) != args[2] {
			return errors.New("invalid fixture name")
		}
		result, err := goalmedia.Calibrate(context.Background(), filepath.Join(args[1], args[2]))
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(result)
	case "verify":
		if filepath.Base(args[2]) != args[2] {
			return errors.New("invalid replay name")
		}
		name := filepath.Join(args[1], args[2])
		info, err := os.Lstat(name)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 4<<20 {
			return errors.New("invalid replay file")
		}
		data, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		result, err := goalmedia.VerifyPlayback(data)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(result)
	}
	return errors.New("unknown media command")
}
