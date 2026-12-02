package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"huahuo.dev/harness/runner/cloud"
)

func bindNode(args []string, input io.Reader) error {
	flags := flag.NewFlagSet("bind", flag.ContinueOnError)
	raw := flags.String("cloud", "", "Team dashboard origin")
	path := flags.String("config", "", "Private node configuration")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("请填写团队后台的站点地址")
	}
	origin, err := bindingOrigin(*raw)
	if err != nil {
		return err
	}
	secret, err := io.ReadAll(io.LimitReader(input, 514))
	if err != nil || len(secret) > 513 {
		return errors.New("无法读取节点令牌")
	}
	token := strings.TrimRight(string(secret), "\r\n")
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	node, err := bindingIdentity(ctx, origin, token)
	if err != nil {
		return err
	}
	file, err := bindingPath(*path)
	if err != nil {
		return err
	}
	lock, err := lockBinding(file)
	if err != nil {
		return err
	}
	defer lock.Close()
	return saveBinding(file, origin, node, token)
}

func bindingOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.RawPath != "" || u.User != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/" && u.Path != "/admin") {
		return "", errors.New("请填写团队后台的站点地址")
	}
	host := strings.ToLower(u.Hostname())
	loopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if u.Scheme != "https" && !(loopback && u.Scheme == "http") {
		return "", errors.New("团队后台地址必须使用 HTTPS")
	}
	port := u.Port()
	if port != "" && !(u.Scheme == "https" && port == "443" || u.Scheme == "http" && port == "80") {
		u.Host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	} else {
		u.Host = host
	}
	u.Path = ""
	return u.String(), nil
}

func bindingPath(path string) (string, error) {
	if path != "" {
		return path, nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "com.hangzhouchuda.huahuo-runner", "config.json"), nil
}

var bindingHTTP = &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

var errBindingUnauthorized = errors.New("这台 Mac 的绑定已失效")
var errBindingUnavailable = errors.New("暂时无法核对这台 Mac 的绑定，请稍后再试")

func bindingReadInterrupted(err error) bool {
	var networkErr net.Error
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.As(err, &networkErr)
}

func bindingIdentity(ctx context.Context, origin, token string) (string, error) {
	if _, err := cloud.New(origin, "binding", token); err != nil {
		return "", err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/api/harness/v1/runner/identity", nil)
	if err != nil {
		return "", err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	resp, err := bindingHTTP.Do(request)
	if err != nil {
		return "", errBindingUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		return "", errBindingUnauthorized
	}
	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
		return "", errBindingUnavailable
	}
	var identity struct{ NodeID string }
	validID := regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
	if resp.StatusCode == http.StatusOK {
		err = json.NewDecoder(io.LimitReader(resp.Body, 2048)).Decode(&identity)
		if bindingReadInterrupted(err) {
			return "", errBindingUnavailable
		}
	}
	if resp.StatusCode != http.StatusOK || err != nil || !validID.MatchString(identity.NodeID) {
		return "", errors.New("后台未确认这台 Mac 的节点身份，请核对绑定")
	}
	return identity.NodeID, nil
}

func saveBinding(path, origin, nodeID, token string) error {
	return saveConfirmedBinding(path, origin, nodeID, token, "")
}

func saveConfirmedBinding(path, origin, nodeID, token, invalidPriorToken string) error {
	content := map[string]json.RawMessage{}
	if data, err := os.ReadFile(path); err == nil {
		prior, err := readConfig(path)
		if err != nil {
			return err
		}
		if prior.Token != "" {
			priorOrigin, err := bindingOrigin(prior.CloudURL)
			if err != nil || priorOrigin != origin || (prior.NodeID != nodeID && prior.Token != invalidPriorToken) {
				return errors.New("此配置已绑定另一个节点，请先在后台核对")
			}
		}
		if err = json.Unmarshal(data, &content); err != nil {
			return err
		}
		if content == nil {
			return errors.New("Runner 配置必须为 JSON 对象")
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	for k, v := range map[string]string{"cloudUrl": origin, "nodeId": nodeID, "token": token} {
		content[k], _ = json.Marshal(v)
	}
	data, err := json.Marshal(content)
	if err != nil {
		return err
	}
	return writePrivateFile(path, data)
}

func writePrivateFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".bind-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
