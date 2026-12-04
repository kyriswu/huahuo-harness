package protocol

import "testing"

func TestLiveTabChoiceAcceptsCommonCaptionsWithStepScopedKeys(t *testing.T) {
	if got := LiveTabChoice("run", "read", "Q&A"); got != "tab:e02d999ed8231a33708cf000" {
		t.Fatal(got)
	}
	for _, s := range []string{"Q&A", "For You 2", "最近(7)", "新栏目", "周报（2）"} {
		if !LiveNavigationTabLabel(s) {
			t.Fatal(s)
		}
	}
	for _, s := range []string{"", "123", "手机号 13800138000", "删除全部", "x' or 'x", "a\nb", "批量转账", "Log in"} {
		if LiveNavigationTabLabel(s) {
			t.Fatal(s)
		}
	}
}
