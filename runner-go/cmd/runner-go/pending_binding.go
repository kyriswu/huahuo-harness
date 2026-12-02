package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"syscall"
	"time"
)

var errBindingBusy = errors.New("这台 Mac 的绑定正在启动，请稍候再试")

// The lock holder publishes only the browser request, never a Runner credential.
type pendingBinding struct {
	Origin    string
	RequestID string
	ExpiresAt int64
}

func (p pendingBinding) page() string { return p.Origin + "/admin?runnerEnrollment=" + p.RequestID }
func (p pendingBinding) hint() string {
	return "请在浏览器确认绑定。核对码 " + p.RequestID[:8] + "。"
}

func activeBinding(path, origin string) (pendingBinding, bool) {
	var p pendingBinding
	f, err := os.Open(path + ".lock")
	if err != nil {
		return p, false
	}
	defer f.Close()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); !errors.Is(err, syscall.EWOULDBLOCK) {
		return p, false
	}
	err = json.NewDecoder(io.LimitReader(f, 4096)).Decode(&p)
	return p, err == nil && p.Origin == origin && enrollmentID.MatchString(p.RequestID) && p.ExpiresAt > time.Now().UnixMilli()
}

func reopenBinding(ctx context.Context, path string, p pendingBinding, open func(string) error, notify func(string), interval time.Duration) error {
	notify(p.hint())
	if err := open(p.page()); err != nil {
		notify("请在浏览器打开 " + p.page())
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if next, active := activeBinding(path, p.Origin); active && next.RequestID == p.RequestID {
				continue
			}
			cfg, err := readConfig(path)
			if err == nil && cfg.Token != "" {
				if origin, err := bindingOrigin(cfg.CloudURL); err == nil && origin == p.Origin {
					node, err := bindingIdentity(ctx, origin, cfg.Token)
					if err != nil {
						return err
					}
					if node == cfg.NodeID {
						notify("已复用这台 Mac 的 Runner 绑定。")
						return nil
					}
				}
			}
			return fmt.Errorf("本次绑定已结束。请重新发起接入")
		}
	}
}
