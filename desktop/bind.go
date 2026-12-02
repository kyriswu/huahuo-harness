package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

const runnerIdentityPath = "/api/harness/v1/runner/identity"

func identifyRunner(ctx context.Context, origin, token string) (string, error) {
	target, err := validateCloud(origin)
	if err != nil {
		return "", err
	}
	if !validRunnerToken(token) {
		return "", errors.New("请输入分配给这台 Mac 的执行器令牌。")
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target+runnerIdentityPath, nil)
	if err != nil {
		return "", errors.New("无法构建节点验证请求。")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return "", errors.New("连接云端失败，请检查地址、网络和 HTTPS 证书。")
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden:
		return "", errors.New("云端拒绝了执行器令牌，请核对这台 Mac 的节点凭据。")
	case http.StatusNotFound, http.StatusMethodNotAllowed:
		return "", errors.New("此云端尚未提供节点验证接口，请检查云端地址或版本。")
	default:
		return "", errors.New("云端未完成节点验证，请核对地址并重试。")
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 2049))
	var identity struct {
		NodeID string `json:"nodeId"`
	}
	if err != nil || len(raw) > 2048 || json.Unmarshal(raw, &identity) != nil || !nodeIDPattern.MatchString(identity.NodeID) {
		return "", errors.New("云端返回的节点身份无效，设置未保存。")
	}
	return identity.NodeID, nil
}

func (s *supervisor) bind(ctx context.Context, input settingsInput) (runnerConfig, error) {
	origin, err := validateCloud(input.CloudURL)
	if err != nil {
		return runnerConfig{}, err
	}
	s.mu.Lock()
	if s.current != nil || s.updateReserved {
		s.mu.Unlock()
		return runnerConfig{}, errors.New("请先停止本机执行器，再更改绑定。")
	}
	prior, err := readConfig(s.configPath)
	s.mu.Unlock()
	if err != nil {
		return runnerConfig{}, err
	}
	token := input.Token
	if token == "" {
		if prior.CloudURL != origin || prior.Token == "" {
			return runnerConfig{}, errors.New("请为这个云端地址输入执行器令牌。")
		}
		token = prior.Token
	}
	nodeID, err := identifyRunner(ctx, origin, token)
	if err != nil {
		return runnerConfig{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, err := readConfig(s.configPath)
	if err != nil {
		return runnerConfig{}, err
	}
	if ctx.Err() != nil || s.current != nil || s.updateReserved || current.Token != prior.Token || current.CloudURL != prior.CloudURL || current.NodeID != prior.NodeID {
		return runnerConfig{}, errors.New("验证期间本机状态已变化，请重新绑定。")
	}
	input.NodeID = nodeID
	return s.saveSettings(current, input)
}
