package protocol

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var protectedNavigationAction = regexp.MustCompile(`(?i)同意|允许|编辑|修改|新建|创建|重置|启用|禁用|开启|关闭|删除|绑定|切换|清除|取消|授权|验证|发送|提交|支付|购买|付款|清空|移除|退出|登出|注销|注册|登录|确认|保存|上传|下载|发布|录制|暂停|停止|拨打|密码|验证码|edit|change|create|reset|enable|disable|start|stop|clear|cancel|accept|allow|authorize|verify|send|submit|pay|buy|purchase|delete|erase|remove|logout|sign.?out|register|login|confirm|save|upload|download|publish|password|转账|汇款|重新登录|sign.?in|log.?in|log.?out|transfer`)

var tabCaption = regexp.MustCompile(`^[\p{L}\p{M}\p{N} &()（）/·_-]+$`)
var tabLetter = regexp.MustCompile(`\p{L}`)
var tabNumber = regexp.MustCompile(`\p{N}{4,}`)
var flutterOrdinal = regexp.MustCompile(`^(?:第 *([1-9][0-9]?) *个标签[，,] *共 *([1-9][0-9]?) *个|Tab ([1-9][0-9]?) of ([1-9][0-9]?))$`)

// Parse only the complete localized ordinal exposed by Flutter accessibility.
func FlutterTabOrdinal(text string) (label string, index, total int, ok bool) {
	label, ordinal, found := strings.Cut(text, "\n")
	if !found || label == "" {
		return "", 0, 0, false
	}
	m := flutterOrdinal.FindStringSubmatch(ordinal)
	if m == nil {
		return "", 0, 0, false
	}
	index, _ = strconv.Atoi(m[1] + m[3])
	total, _ = strconv.Atoi(m[2] + m[4])
	return label, index, total, true
}

func ProtectedNavigationAction(label string) bool {
	return protectedNavigationAction.MatchString(label)
}

// A caption is eligible only after the driver has verified its tab role.
func LiveNavigationTabLabel(label string) bool {
	return utf8.RuneCountInString(label) <= 32 && strings.TrimSpace(label) == label && tabCaption.MatchString(label) && tabLetter.MatchString(label) && !tabNumber.MatchString(label) && !ProtectedNavigationAction(label)
}

// Preserve public names used by older clients. Keep all other captions on the
// device: the cloud can bind the model's reading of the screenshot to this key.
func LiveTabChoice(runID, stepID, label string) string {
	switch label {
	case "首页", "我的", "发现", "设置", "概览", "分类", "帮助",
		"Home", "Profile", "Explore", "Discover", "Settings", "Overview", "Categories", "Help":
		return label
	}
	return LiveTabKey(runID, stepID, label)
}

func LiveTabKey(runID, stepID, label string) string {
	digest := sha256.Sum256([]byte(runID + "\x00" + stepID + "\x00" + label))
	return "tab:" + hex.EncodeToString(digest[:12])
}

func (s Step) ReadOnlyNavigationCheckpoint() bool {
	switch s.Action {
	case "wait", "assertVisible", "assertText":
		return true
	}
	return false
}

// Validate explicit discovery scope before an offer or restored job is saved.
func (j Job) ValidNavigationStepIDs() bool {
	ids := j.Recovery.NavigationStepIDs
	if ids == nil {
		return true
	}
	if !j.Recovery.DiscoverNavigation || len(ids) == 0 || len(ids) > MaxCaseSteps {
		return false
	}
	eligible := map[string]bool{}
	for _, step := range j.Steps {
		// Duplicate IDs cannot uniquely bind an authorized checkpoint.
		_, duplicate := eligible[step.ID]
		eligible[step.ID] = !duplicate && step.ID != "" && step.ReadOnlyNavigationCheckpoint()
	}
	for _, id := range ids {
		if !eligible[id] {
			return false
		}
		delete(eligible, id)
	}
	return true
}
