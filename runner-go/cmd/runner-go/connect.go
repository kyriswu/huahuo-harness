package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"

	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"syscall"
	"time"
)

const teamCloud = "https://harness.hzkeyouxiang.cn"

var enrollmentID = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")

// The login agent and an interactive setup command may start together.
// Holding this lock also keeps legacy token binding from replacing a concurrent enrollment.
func lockBinding(path string) (*os.File, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errBindingBusy
		}
		return nil, err
	}
	if err := lock.Truncate(0); err != nil {
		lock.Close()
		return nil, err
	}
	return lock, nil
}

func enrollmentSecret(path, origin string) (string, error) {
	// Distinct installations and distinct team sites have independent secrets.
	hash := sha256.Sum256([]byte(origin))
	key := path + ".install-" + hex.EncodeToString(hash[:8])
	info, err := os.Lstat(key)
	if err == nil {
		if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() != 64 {
			return "", errors.New("本机接入凭据文件无效或权限不正确")
		}
		data, err := os.ReadFile(key)
		if err != nil {
			return "", err
		}
		if _, err := hex.DecodeString(string(data)); err != nil {
			return "", errors.New("本机接入凭据文件无效")
		}
		return string(data), nil
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	var random [32]byte
	if _, err = rand.Read(random[:]); err != nil {
		return "", err
	}
	secret := hex.EncodeToString(random[:])
	return secret, writePrivateFile(key, []byte(secret))
}

type enrollmentReply struct {
	Status    string `json:"status"`
	RequestID string `json:"requestId"`
	ExpiresAt int64  `json:"expiresAt"`
	NodeID    string `json:"nodeId"`
	Token     string `json:"token"`
}

func requestEnrollment(ctx context.Context, endpoint, credential string, payload []byte) (enrollmentReply, bool, error) {
	var reply enrollmentReply
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return reply, false, err
	}
	req.Header.Set("Content-Type", "application/json")
	if credential != "" {
		req.Header.Set("Authorization", "Bearer "+credential)
	}
	resp, err := bindingHTTP.Do(req)
	if err != nil {
		return reply, true, errors.New("无法连接团队后台，请检查网络后重试")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return reply, resp.StatusCode >= 500 || resp.StatusCode == 429, fmt.Errorf("团队后台暂时无法接入这台 Mac（HTTP %d）", resp.StatusCode)
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&reply); err != nil {
		return reply, bindingReadInterrupted(err), errors.New("团队后台的接入响应无效")
	}
	return reply, false, nil
}

// A zero attempt limit uses the remaining enrollment deadline. A denial always returns immediately.
func confirmBindingIdentity(ctx context.Context, origin, token string, interval time.Duration, maxAttempts int) (string, error) {
	for attempt := 1; ; attempt++ {
		node, err := bindingIdentity(ctx, origin, token)
		if !errors.Is(err, errBindingUnavailable) || attempt == maxAttempts {
			return node, err
		}
		select {
		case <-ctx.Done():
			return "", errBindingUnavailable
		case <-time.After(interval):
		}
	}
}

func connectRunner(ctx context.Context, origin, path, name string, open func(string) error, notify func(string), interval time.Duration) error {
	lock, err := lockBinding(path)
	if errors.Is(err, errBindingBusy) {
		if p, active := activeBinding(path, origin); active {
			return reopenBinding(ctx, path, p, open, notify, interval)
		}
	}
	if err != nil {
		return err
	}
	defer lock.Close()
	var invalidPriorToken string
	if cfg, err := readConfig(path); err == nil && cfg.Token != "" {
		prior, err := bindingOrigin(cfg.CloudURL)
		if err != nil || prior != origin {
			return errors.New("这台 Mac 已配置其他后台，请先核对现有配置")
		}
		node, err := confirmBindingIdentity(ctx, origin, cfg.Token, interval, 3)
		switch {
		case errors.Is(err, errBindingUnauthorized):
			invalidPriorToken = cfg.Token
			notify("原绑定已失效，请在团队网页重新确认这台 Mac。")
		case err != nil:
			return err
		case node != cfg.NodeID:
			return errors.New("本机节点与后台记录不一致，请联系维护人核对")
		default:
			notify("已复用这台 Mac 的 Runner 绑定。")
			return nil
		}
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	secret, err := enrollmentSecret(path, origin)
	if err != nil {
		return err
	}
	params := map[string]string{"name": name, "installationSecret": secret}
	if invalidPriorToken != "" {
		hash := sha256.Sum256([]byte(invalidPriorToken))
		params["reconfirmFrom"] = hex.EncodeToString(hash[:])
	}
	payload, err := json.Marshal(params)
	if err != nil {
		return err
	}
	var requestID string
	for {
		reply, retry, err := requestEnrollment(ctx, origin+"/api/harness/v1/runner/enroll/start", "", payload)
		if err != nil {
			if requestID == "" || !retry {
				return err
			}
		} else {
			switch reply.Status {
			case "approved":
				node, err := confirmBindingIdentity(ctx, origin, reply.Token, interval, 0)
				if err != nil {
					return err
				}
				if node != reply.NodeID {
					return errors.New("授权响应与后台确认的节点不一致")
				}
				if err = saveConfirmedBinding(path, origin, node, reply.Token, invalidPriorToken); err != nil {
					return err
				}
				notify("团队后台已确认这台 Mac，绑定已保存。")
				return nil
			case "pending":
				if !enrollmentID.MatchString(reply.RequestID) {
					return errors.New("团队后台返回的绑定请求号无效")
				}
				if requestID != "" && reply.RequestID != requestID {
					return errors.New("原绑定确认已过期，请重新发起接入")
				}
				if requestID == "" {
					requestID = reply.RequestID
					deadline := time.UnixMilli(reply.ExpiresAt)
					if !deadline.After(time.Now()) {
						return errors.New("本次绑定确认已过期，请重试")
					}
					var cancel context.CancelFunc
					ctx, cancel = context.WithDeadline(ctx, deadline)
					defer cancel()
					pending := pendingBinding{origin, requestID, reply.ExpiresAt}
					openErr := open(pending.page())
					if err := json.NewEncoder(lock).Encode(pending); err != nil {
						return err
					}
					notify(fmt.Sprintf("请在浏览器登录团队账号，确认绑定「%s」。核对码 %s。", name, requestID[:8]))
					if openErr != nil {
						notify("请在浏览器打开 " + pending.page())
					}
				}
			default:
				return errors.New("团队后台返回了未知的接入状态")
			}
		}
		select {
		case <-ctx.Done():
			return errors.New("本次绑定确认已结束，可重新发起接入")
		case <-time.After(interval):
		}
	}
}

func connectCommand(args []string, notify func(string)) error {
	flags := flag.NewFlagSet("connect", flag.ContinueOnError)
	raw := flags.String("cloud", teamCloud, "Team dashboard origin")
	file := flags.String("config", "", "Private Runner configuration file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("用法：HuahuoRunner connect --cloud 团队后台地址")
	}
	origin, err := bindingOrigin(*raw)
	if err != nil {
		return err
	}
	path, err := bindingPath(*file)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	open := func(page string) error { return exec.CommandContext(ctx, "open", page).Run() }
	if err = connectRunner(ctx, origin, path, nodeDisplayName(), open, notify, 3*time.Second); err != nil {
		return err
	}
	if *file == "" {
		if exe, err := os.Executable(); err == nil && filepath.Base(filepath.Dir(exe)) == "MacOS" {
			_, err = menuCommand([]string{"enable"})
			return err
		}
	}
	return nil
}
