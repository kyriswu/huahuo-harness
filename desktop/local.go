package main

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
)

const localOrigin = "wails://localhost"

//go:embed web/*
var localAssets embed.FS

type localUI struct {
	runner *supervisor
	key    string
}

func newLocalUI(runner *supervisor) (*localUI, error) {
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		return nil, err
	}
	return &localUI{runner: runner, key: hex.EncodeToString(key[:])}, nil
}

func (h *localUI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
	if (r.URL.Scheme != "" && r.URL.Scheme != "wails") || r.Host != "localhost" || r.URL.RawQuery != "" || r.URL.RawPath != "" {
		http.NotFound(w, r)
		return
	}
	origin := r.Header.Get("Origin")
	if origin != "" && origin != "null" && origin != localOrigin {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodGet {
		switch r.URL.Path {
		case "/", "/index.html":
			h.asset(w, "index.html", "text/html; charset=utf-8")
			return
		case "/app.js":
			h.asset(w, "app.js", "text/javascript; charset=utf-8")
			return
		case "/app.css":
			h.asset(w, "app.css", "text/css; charset=utf-8")
			return
		}
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Harness-Local")), []byte(h.key)) != 1 {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodGet {
		h.get(w, r)
		return
	}
	if r.Method == http.MethodPost {
		h.post(w, r)
		return
	}
	http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
}

func (h *localUI) asset(w http.ResponseWriter, file, contentType string) {
	data, err := localAssets.ReadFile("web/" + file)
	if err != nil {
		http.Error(w, "Unavailable", http.StatusInternalServerError)
		return
	}
	if file == "index.html" {
		data = bytes.Replace(data, []byte("__NATIVE_TOKEN__"), []byte(h.key), 1)
	}
	w.Header().Set("Content-Type", contentType)
	_, _ = w.Write(data)
}

func (h *localUI) get(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/local/status":
		config, err := readConfig(h.runner.configPath)
		if err != nil {
			writeLocalError(w, err)
			return
		}
		status := h.runner.status()
		writeLocalJSON(w, http.StatusOK, map[string]any{
			"settings": config.public(), "state": status.State, "running": status.Running, "failure": status.Failure, "login": loginStatus(),
			"wda": config.IOSWDA, "managedWda": config.IOSManagedWDA,
		})
	case "/local/runner-status":
		writeLocalJSON(w, http.StatusOK, h.runner.status())
	case "/local/login-status":
		writeLocalJSON(w, http.StatusOK, map[string]string{"login": loginStatus()})
	case "/local/devices":
		inventory, err := h.runner.devices(r.Context())
		if err != nil {
			writeLocalError(w, err)
			return
		}
		writeLocalJSON(w, http.StatusOK, inventory)
	default:
		http.NotFound(w, r)
	}
}

func (h *localUI) post(w http.ResponseWriter, r *http.Request) {
	var err error
	var body any = map[string]bool{"ok": true}
	switch r.URL.Path {
	case "/local/settings", "/local/bind":
		var input settingsInput
		if err = decodeLocal(w, r, &input); err == nil {
			var config runnerConfig
			if r.URL.Path == "/local/bind" {
				config, err = h.runner.bind(r.Context(), input)
			} else {
				config, err = h.runner.configure(input)
			}
			body = config.public()
		}
	case "/local/start":
		err = h.runner.start()
	case "/local/stop":
		err = h.runner.stop()
	case "/local/pair", "/local/connect":
		var input struct {
			Address string `json:"address"`
			Code    string `json:"code"`
		}
		if err = decodeLocal(w, r, &input); err != nil {
			break
		}
		config, readErr := readConfig(h.runner.configPath)
		if readErr != nil {
			err = readErr
			break
		}
		path := config.ADBPath
		if path == "" {
			path = h.runner.defaultADB
		}
		adb := adbRunner{path: path}
		if r.URL.Path == "/local/pair" {
			var connected bool
			connected, err = adb.pair(r.Context(), input.Address, input.Code)
			body = map[string]bool{"paired": err == nil, "connected": connected}
		} else {
			err = adb.connect(r.Context(), input.Address)
		}
	case "/local/wda":
		var input struct {
			UDID     string `json:"udid"`
			Endpoint string `json:"endpoint"`
			Remove   bool   `json:"remove,omitempty"`
		}
		if err = decodeLocal(w, r, &input); err != nil {
			break
		}
		if input.Remove {
			input.Endpoint = ""
		} else if strings.TrimSpace(input.Endpoint) == "" {
			err = errors.New("请填写手动 WDA 地址。")
			break
		}
		err = h.runner.updateWDA(func(config *runnerConfig) error {
			return changeWDA(config, input.UDID, input.Endpoint)
		})
	case "/local/wda-managed":
		var input managedWDAChange
		if err = decodeLocal(w, r, &input); err == nil {
			err = h.runner.updateWDA(func(config *runnerConfig) error {
				return changeManagedWDA(config, input)
			})
		}
	case "/local/login":
		var input struct {
			Enabled *bool `json:"enabled"`
		}
		if err = decodeLocal(w, r, &input); err != nil {
			break
		}
		if input.Enabled == nil {
			err = errors.New("请指定是否在登录时启动。")
			break
		}
		changed := setLogin(*input.Enabled)
		state := loginStatus()
		if !changed && !(*input.Enabled && (state == "approval-required" || state == "enabled")) {
			err = errors.New("系统未能修改登录项。请在「系统设置 → 通用 → 登录项与扩展」查看。")
			break
		}
		body = map[string]string{"login": state}
	case "/local/login-settings":
		if err = decodeLocal(w, r, &struct{}{}); err == nil && !openLoginSettings() {
			err = errors.New("请在「系统设置 → 通用 → 登录项」中查看花火 Runner。")
		}
	case "/local/notifications":
		requestNotifications()
	case "/local/test-notification":
		notify("花火 Runner", "本机通知已送达。")
	default:
		http.NotFound(w, r)
		return
	}
	if err != nil {
		writeLocalError(w, err)
		return
	}
	writeLocalJSON(w, http.StatusOK, body)
}

func decodeLocal(w http.ResponseWriter, r *http.Request, value any) error {
	contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || contentType != "application/json" {
		return errors.New("设置请求格式无效。")
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8_192))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil || decoder.Decode(new(any)) != io.EOF {
		return errors.New("设置请求格式无效。")
	}
	return nil
}

func writeLocalJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeLocalError(w http.ResponseWriter, err error) {
	writeLocalJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
}
