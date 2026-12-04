package protocol

import (
	"regexp"
	"slices"
	"strings"
)

type BusinessContext struct {
	Goal          string         `json:"goal"`
	PassCondition string         `json:"passCondition"`
	Rules         []BusinessRule `json:"rules"`
}
type BusinessRule struct {
	Source string `json:"source"`
	Text   string `json:"text"`
}

var membershipOffer = regexp.MustCompile(`(?i)(?:开通|购买|续费|升级(?:为)?|订阅|解锁)\s*(?:VIP|会员)|(?:会员|VIP)\s*(?:专享|专属|已过期|到期|资格不足)|(?:membership|subscription) (?:required|expired)|(?:subscribe|upgrade) to (?:premium|pro|continue)|members[ -]only`)

func IsMembershipOffer(text string) bool { return membershipOffer.MatchString(text) }

var biometricPrompt = regexp.MustCompile(`(?i)(?:use|confirm with|verify with|authenticate (?:with|using)) (?:face id|touch id)|(?:Face ID|Touch ID).{0,10}(?:验证|认证)|(?:请|使用).{0,5}(?:面容 ID|触控 ID|Face ID|Touch ID)|biometric authentication|verify (?:your )?fingerprint|指纹验证|验证指纹|面容识别|面容验证|人脸验证`)
var permissionPrompt = regexp.MustCompile(`(?i)是否允许|是否同意|(?:想要?|请求)(?:访问|使用)(?:您的|你的)?(?:相机|摄像头|麦克风|照片|位置)|请求.{0,12}权限|授予.{0,12}权限|用户协议|隐私政策|would like to (?:access|use)|allow .{1,130}(?: access| to (?:access|use|record|take|send))|permission (?:request|required)|privacy policy|terms of service`)

var paymentPrompt = regexp.MustCompile(`(?i)确认支付|立即付款|购买确认|完成付款|confirm (?:payment|purchase)|pay now`)

var consentChoice = regexp.MustCompile(`(?im)^(?:allow(?: once| while using the app| all the time)?|grant permission|同意并继续|允许(?:一次|使用|访问)?|仅此一次|使用时允许|始终允许)$`)

// The title sometimes contains a personal device or source app name.
var pastePrompt = regexp.MustCompile(`(?i)(?:想(?:要)?从.{1,160}粘贴|想(?:要)?從.{1,160}貼上|would like to paste from|wants to paste from)`)

func PasteDenial(text string, buttons []string) string {
	if !pastePrompt.MatchString(text) || len(buttons) != 2 {
		return ""
	}
	var deny string
	var allow bool
	for _, b := range buttons {
		switch strings.ToLower(strings.ReplaceAll(b, "’", "'")) {
		case "允许粘贴", "允許貼上", "allow paste":
			allow = true
		case "不允许粘贴", "不允許貼上", "don't allow paste", "do not allow paste":
			deny = b
		}
	}
	if !allow {
		return ""
	}
	return deny
}

// HumanPromptKind recognizes explicit requests without acting on them.
func HumanPromptKind(kind, text string, buttons []string) string {
	switch {
	case biometricPrompt.MatchString(text):
		return "biometric"
	case kind == "permission" || pastePrompt.MatchString(text) || permissionPrompt.MatchString(text) || consentChoice.MatchString(text) || slices.ContainsFunc(buttons, consentChoice.MatchString):
		return "permission"
	case IsMembershipOffer(text) || slices.ContainsFunc(buttons, IsMembershipOffer):
		return "membership"
	case paymentPrompt.MatchString(text) || slices.ContainsFunc(buttons, paymentPrompt.MatchString):
		return "unexpected-prompt"
	default:
		return ""
	}
}

// HumanChallenge preserves a decision that belongs to the operator. An
// observed dialog and the case's original assertion are separate evidence.
type HumanChallenge struct{ Kind string }

func (e *HumanChallenge) Error() string {
	switch e.Kind {
	case "pairing-button":
		return "请核对本用例分配的硬件编号，按一下这台硬件的配对键。Runner 会重新读取手机上本步骤指定的结果。"
	case "assertion-review":
		return "复核后现场仍与原断言不一致，正在等待测试员决定。"
	case "manual-verification":
		return "Runner 无法核实当前步骤的结果，正在等待人工确认。"
	case "picker":
		return "请在手机的系统选择器中按用例选择文件或照片，然后返回测试应用。"
	case "membership":
		return "当前显示会员开通提示，原步骤尚未核实。请保留弹窗，只读核对本次测试账号及权益是否有效。"
	case "biometric":
		return "手机正在请求生物认证，请由本人按测试用例确认。"
	case "permission":
		return "手机正在请求授权或同意，请在手机上核对这项请求并按测试用例选择。"
	default:
		return "当前步骤遇到未预期的弹窗。请查看手机并描述提示及选项，以便核对原用例。"
	}
}
