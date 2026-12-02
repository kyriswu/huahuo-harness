package runner

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"unicode"

	"huahuo.dev/harness/runner/protocol"
)

var errPermissionChoiceUnverified = errors.New("已核对应用页面，但没有证据证实用例指定的权限选择。结果未能核实。")

func permissionOutcomeRequired(j *Journal, step protocol.Step, result *Element) bool {
	if step.Permission.Accuracy != "" {
		return j.SystemChoice != "acknowledged" || j.HandoffChallenge != ""
	}
	if step.Permission.Choice == "deny" && !step.Permission.RequirePrompt {
		// An acknowledged native choice plus the authored business effect
		// suffices during the same attempt. An arbitrary status label does not.
		return j.SystemChoice != "acknowledged" || j.SystemChoiceReadOnly || j.HandoffChallenge != "" ||
			!matchesAuthoredPermissionText(j, step, result.Text)
	}
	if step.Permission.Choice != "allow" && j.SystemChoice != "acknowledged" {
		return true
	}
	return j.HandoffChallenge != "" || j.SystemChoiceReadOnly || j.SystemChoice == "observed" || j.SystemChoice == "sent"
}

func matchesAuthoredPermissionText(j *Journal, step protocol.Step, text string) bool {
	if strings.TrimSpace(text) == "" {
		return false
	}
	if expected := tapExpectedText(j, step); expected != nil {
		return text == *expected
	}
	// Match the planner's exact visible-text selectors. A resource ID,
	// partial search, or arbitrary XPath can also return incidental text.
	after := *step.After
	switch after.Using {
	case "accessibility id":
		return after.Value == text
	case "-android uiautomator":
		return j.Assignment.Job.Platform == protocol.Android && !strings.ContainsAny(text, "\"\\;") &&
			strings.IndexFunc(text, unicode.IsControl) < 0 && after == handoffNavLocator(protocol.Android, text)
	case "xpath":
		literal := "'" + text + "'"
		if strings.Contains(text, "'") {
			literal = "\"" + text + "\""
			if strings.Contains(text, "\"") {
				literal = "concat('" + strings.ReplaceAll(text, "'", "','\"'\",'") + "')"
			}
		}
		attributes := []string{"label", "name", "value"}
		if j.Assignment.Job.Platform == protocol.Android {
			attributes = []string{"text", "content-desc"}
		}
		return after.Value == "//*[@"+strings.Join(attributes, "="+literal+" or @")+"="+literal+"]"
	}
	return false
}

// Match the same branch-neutral completions rejected by the case planner.
// Older saved cases and direct assignments also reach this verifier.
var neutralPermissionReceipt = regexp.MustCompile(`(?i)^((权限|授权|申请|请求|操作|选择|弹窗)*(已)?(处理|完成|关闭)(完毕)?|((permission|decision|dialog|request|action)[ _-]*)*(done|closed|completed?|finished|handled))$`)

func onlyPermissionCompletion(step protocol.Step, result *Element) bool {
	if observedPermissionChoice(step, result) != "" {
		return false
	}
	value := strings.TrimSpace(result.Text)
	if value == "" {
		value = step.After.Value
		if _, tail, ok := strings.Cut(value, ":id/"); ok {
			value = tail
		}
	}
	return neutralPermissionReceipt.MatchString(strings.TrimRightFunc(value, func(r rune) bool {
		return unicode.IsPunct(r) || unicode.IsSpace(r)
	}))
}

var permissionNames = map[string]string{"camera": "相机", "microphone": "麦克风", "photos": "照片", "location": "定位"}

// Only exact, kind-bound status receipts have built-in meaning. App-specific
// business effects must be explicitly declared exclusive to the chosen branch.
func permissionReceipt(kind, value string) string {
	name := permissionNames[kind]
	if name == "" {
		return ""
	}
	value = strings.TrimRight(strings.ToLower(strings.TrimSpace(value)), "。.")
	value = strings.Replace(value, name+"权限", name, 1)
	switch value {
	case kind + "_denied", name + "已拒绝":
		return "deny"
	case kind + "_granted", name + "已允许", name + "已授权":
		return "allow"
	case kind + "_granted_once", name + "仅此一次已允许":
		return "allowOnce"
	case kind + "_granted_while_using", name + "使用期间已允许":
		return "whileUsing"
	}
	return ""
}

func observedPermissionChoice(step protocol.Step, result *Element) string {
	choice := permissionReceipt(step.Permission.Kind, result.Text)
	if choice == "" && (step.After.Using == "id" || step.After.Using == "accessibility id") {
		id := step.After.Value
		if _, tail, ok := strings.Cut(id, ":id/"); ok {
			id = tail
		}
		choice = permissionReceipt(step.Permission.Kind, id)
	}
	return choice
}

func agreesWithPermission(p *protocol.CasePermission, choice string) bool {
	return choice == p.Choice || p.Choice == "allow" && (choice == "allowOnce" || choice == "whileUsing")
}

func contradictsPermission(p *protocol.CasePermission, choice string) bool {
	if choice == "" || agreesWithPermission(p, choice) {
		return false
	}
	// A generic granted state doesn't reveal grant duration.
	return choice != "allow" || p.Choice == "deny"
}

// A scoped location receipt names both the precision and the grant, for example
// location_approximate_granted_while_using. A generic grant cannot prove precision.
func locationReceipt(step protocol.Step, result *Element) (matched, contrary bool) {
	p := step.Permission
	if p.Kind != "location" || p.Accuracy == "" {
		return false, false
	}
	values := []string{result.Text}
	if step.After.Using == "id" || step.After.Using == "accessibility id" {
		id := step.After.Value
		if _, tail, ok := strings.Cut(id, ":id/"); ok {
			id = tail
		}
		values = append(values, id)
	}
	for _, value := range values {
		status, ok := strings.CutPrefix(strings.ToLower(strings.TrimSpace(value)), "location_")
		precision, grant, _ := strings.Cut(status, "_")
		if !ok || (precision != "precise" && precision != "approximate") {
			continue
		}
		choice := permissionReceipt("location", "location_"+grant)
		if choice == "" {
			continue
		}
		if precision != p.Accuracy || contradictsPermission(p, choice) {
			return false, true
		}
		matched = matched || agreesWithPermission(p, choice)
	}
	return matched, false
}

func permissionOutcomeContradicted(step protocol.Step, result *Element) bool {
	_, contraryAccuracy := locationReceipt(step, result)
	return contraryAccuracy || contradictsPermission(step.Permission, observedPermissionChoice(step, result))
}

func permissionOutcomeProved(step protocol.Step, result *Element) bool {
	if step.Permission.Accuracy != "" {
		matched, _ := locationReceipt(step, result)
		return matched
	}
	return step.Permission.AfterProvesChoice || agreesWithPermission(step.Permission, observedPermissionChoice(step, result))
}

// Read the actual state once, including a contrary status in the same control.
// A shared "done" marker, missing control or read error does not prove denial.
func readPermissionOutcome(ctx context.Context, session Session, j *Journal, step protocol.Step) (*Element, bool, error) {
	result, err := readProof(ctx, session, j.Assignment.Job.AppID, *step.After, nil, true)
	if result == nil || err != nil {
		return result, false, err
	}
	if permissionOutcomeContradicted(step, result) {
		return nil, true, nil
	}
	if expected := tapExpectedText(j, step); expected != nil && result.Text != *expected {
		return nil, false, nil
	}
	return result, false, nil
}
