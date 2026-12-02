package runner

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRepeatedVerificationKeepsSeparateBoundedTimings(t *testing.T) {
	var times verificationTimes
	for i := 1; i <= 120; i++ {
		times.add("系统界面读取", time.Now().Add(-time.Duration(i)*time.Millisecond), nil)
		times.add("点击结果读取", time.Now(), context.DeadlineExceeded)
	}
	j := journal(step("choose", "tap"))
	err := times.publish(Executor{Store: recoveryStore(t)}, &j, "choose")
	if err != nil || len(j.Events) != 1 {
		t.Fatalf("events=%d err=%v", len(j.Events), err)
	}
	message := j.Events[0].Message
	for _, g := range times.groups {
		if !strings.Contains(message, fmt.Sprintf("%s 120 次，共 %dms，最慢 %dms、%dms、%dms", g.label, g.total, g.slowest[2], g.slowest[1], g.slowest[0])) {
			t.Fatal(message)
		}
	}
	if !strings.Contains(message, "超时 120 次") || len(message) > 500 || len(times.groups) != 2 || times.groups[0].total < 7260 || times.groups[0].slowest[2] < 120 {
		t.Fatal(message)
	}
}
