package ios

import (
	"net/http"
	"strings"
)

type unavailableWDA struct {
	cause  *CommandError
	detail string
}

func (e *unavailableWDA) Error() string             { return e.detail }
func (e *unavailableWDA) Unwrap() error             { return e.cause }
func (e *unavailableWDA) WDARecoveryReason() string { return e.detail }

// Only session setup and observations can enter window recovery. A 503
// acknowledging a tap, text entry or other mutation has an uncertain outcome.
func wdaResponseError(method, route string, status int, code, reason string) error {
	cause := &CommandError{Code: code, Status: status}
	if status != http.StatusServiceUnavailable {
		return cause
	}
	switch code {
	case "invalid response", "request failed", "unknown error", "timeout", "service unavailable":
	default:
		return cause
	}
	operation := ""
	switch {
	case route == "/status" && method == http.MethodGet:
		operation = "检查会话"
	case route == "/session" && method == http.MethodPost:
		operation = "创建会话"
	case strings.HasPrefix(route, "/session/"):
		_, tail, hasTail := strings.Cut(strings.TrimPrefix(route, "/session/"), "/")
		if method == http.MethodGet {
			if hasTail {
				operation = "读取界面"
			} else {
				operation = "核对已有会话"
			}
		} else if method == http.MethodPost && (tail == "element" || tail == "elements" || tail == "wda/apps/state" || strings.HasPrefix(tail, "element/") && strings.HasSuffix(tail, "/elements")) {
			operation = "读取界面"
		}
	}
	if operation == "" {
		return cause
	}
	var why string
	switch reason {
	case "timeout":
		why = "助手等待本机 WDA 响应超时"
	case "connection-refused":
		why = "助手无法连到本机 WDA"
	case "connection-lost":
		why = "助手与本机 WDA 的连接中断"
	case "non-http":
		why = "助手未收到 HTTP 响应"
	case "transport-error":
		why = "助手到本机 WDA 的请求失败"
	case "upstream-503":
		why = "WDA 服务返回暂不可用"
	case "oversize":
		return &CommandError{Code: "response too large", Status: status}
	case "invalid-json":
		return &CommandError{Code: "malformed response body", Status: status}
	default:
		if code == "invalid response" {
			why = "响应未提供底层原因"
		} else {
			why = "WDA 错误码 " + code
		}
	}
	return &unavailableWDA{cause: cause, detail: "WDA " + operation + "遇到 HTTP 503，" + why + "。"}
}
