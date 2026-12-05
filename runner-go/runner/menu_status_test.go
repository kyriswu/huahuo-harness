package runner

import (
	"errors"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/cloud"
	"huahuo.dev/harness/runner/protocol"
)

func TestMenuFollowsRealCheckpointsAndOnlyAlertsWhenNeeded(t *testing.T) {
	var history []MenuStatus
	m := NewMenuMonitor(func(s MenuStatus) { history = append(history, s) })
	device := protocol.Device{ID: "phone", Platform: protocol.Android, Name: "OPPO", Connection: "connected", Screen: &protocol.Screen{Lock: "locked"}}
	observe := func() { m.inventory([]protocol.Device{device}, nil, nil) }
	expect := func(mode, badge, title string) MenuStatus {
		t.Helper()
		got := history[len(history)-1]
		if got.Mode != mode || got.Badge != badge || !strings.Contains(got.Title, title) {
			t.Fatalf("unexpected menu: %+v", got)
		}
		return got
	}
	observe()
	if got := expect("idle", "", "空闲"); got.Devices != "已连接 1 台设备 · 0 台工作中" || got.Android.Names != "OPPO" {
		t.Fatalf("missing connected Android: %+v", got)
	}
	observe()
	if len(history) != 1 {
		t.Fatal("identical heartbeat repainted the menu")
	}
	j := Journal{Assignment: protocol.Assignment{HardwareHash: "phone", Job: protocol.Job{RunID: "run1", CaseID: "验证码登录", Steps: []protocol.Step{{ID: "first"}, {ID: "second"}, {}, {}, {}}}}, Checkpoint: 1}
	m.journal(&j)
	expect("human", "!", "解锁")
	device.Screen.Lock = "unlocked"
	observe()
	if !strings.Contains(expect("working", "2/5", "第 2/5 步").Task, "second") {
		t.Fatal("missing current step")
	}
	j.HandoffUntil = 1
	j.Assignment.Job.Steps[1].Action, j.Assignment.Job.Steps[1].VerifyAction = "handoff", true
	j.HandoffActionEvidence = "before-open"
	m.journal(&j)
	expect("working", "2/5", "执行")
	j.HandoffActionEvidence = "start"
	m.journal(&j)
	expect("working", "2/5", "执行")
	j.HandoffID = "6fa3159b-7624-4727-bdab-20cbf1900474"
	m.journal(&j)
	expect("human", "!", "人工")
	j.HandoffUntil = 0
	m.journal(&j)
	m.inventory(nil, nil, nil)
	expect("attention", "!", "断开")
	observe()
	expect("working", "2/5", "执行")
	j.Checkpoint = 5
	j.Result = &protocol.Result{Verdict: "passed"}
	m.journal(&j)
	expect("working", "…", "回传")
	m.finished("run1")
	if got := expect("idle", "", "空闲"); got.Task != "" || got.Notice != "" {
		t.Fatalf("completed result remained in the menu: %+v", got)
	}
	device.Readiness = "blocked"
	observe()
	expect("attention", "!", "准备受阻")
	device.Screen.Lock = "locked"
	observe()
	expect("idle", "", "空闲")
	m.inventory(nil, errors.New("offline"), nil)
	expect("attention", "!", "后台")
	observe()
	expect("idle", "", "空闲")
}

func TestHandoffMenuShowsAssignedPhoneActionAndCompletion(t *testing.T) {
	var view MenuStatus
	menu := NewMenuMonitor(func(s MenuStatus) { view = s })
	menu.inventory([]protocol.Device{
		{ID: "a", Platform: protocol.IOS, Name: "iPhone", Connection: "connected"},
		{ID: "b", Platform: protocol.Android, Name: "OPPO Find X9 Pro", Connection: "connected"},
	}, nil, nil)
	j := Journal{Assignment: protocol.Assignment{HardwareHash: "b", ConnectionID: "device-b", Job: protocol.Job{
		RunID: "r", Steps: []protocol.Step{{ID: "focus", Action: "handoff", Prompt: "轻点验证码输入框", CompletionDescription: "验证码输入框中出现光标"}, {ID: "verify"}},
	}}, HandoffUntil: 1}
	menu.journal(&j)
	if view.Mode != "human" || !strings.Contains(view.Title, "第 1/2 步") || view.Task != "设备 · OPPO Find X9 Pro" || view.Instruction != "轻点验证码输入框" || view.Completion != "验证码输入框中出现光标" || view.Devices != "已连接 2 台设备 · 1 台工作中" || view.Android.Working != 1 || view.IPhone.Working != 0 {
		t.Fatalf("missing handoff information: %+v", view)
	}
	j.Events = append(j.Events, protocol.Event{StepID: "focus", Kind: "recovery", Message: overlayPermission})
	menu.journal(&j)
	if !strings.Contains(view.Instruction, overlayPermission) || !strings.Contains(view.Instruction, "轻点验证码输入框") || view.Completion != "验证码输入框中出现光标" {
		t.Fatalf("overlay hid the original handoff: %+v", view)
	}
	j.Events = append(j.Events, protocol.Event{StepID: "focus", Kind: "recovery", Message: overlayCleared})
	menu.inventory(nil, errors.New("offline"), nil)
	menu.journal(&j)
	if view.Task != "设备 · OPPO Find X9 Pro" || view.Instruction != "轻点验证码输入框" || view.Completion != "验证码输入框中出现光标" {
		t.Fatalf("handoff details lost during reconnection: %+v", view)
	}
	j.Checkpoint = 1
	j.HandoffUntil = 0
	menu.journal(&j)
	if view.Instruction != "" || view.Completion != "" {
		t.Fatal("obsolete instructions remain after checkpoint")
	}
	fresh := NewMenuMonitor(func(s MenuStatus) { view = s })
	j.Checkpoint = 0
	j.HandoffUntil = 1
	fresh.journal(&j)
	if view.Task != "设备 · device-b" {
		t.Fatalf("journal did not identify phone before discovery: %q", view.Task)
	}
}

func TestMenuCountsConnectedAndWorkingPhonesPerPlatform(t *testing.T) {
	var view MenuStatus
	menu := NewMenuMonitor(func(s MenuStatus) { view = s })
	phone := protocol.Device{ID: "ios", Platform: protocol.IOS, Name: "iPhone 11", Connection: "connected"}
	oppo := protocol.Device{ID: "oppo", Platform: protocol.Android, Name: "OPPO", Connection: "connected"}
	pixel := protocol.Device{ID: "pixel", Platform: protocol.Android, Name: "Pixel", Connection: "connected"}
	offline := protocol.Device{ID: "offline", Platform: protocol.IOS, Name: "iPhone 15", Connection: "offline"}
	qualify := func(id, deviceID string) Journal {
		return Journal{Assignment: protocol.Assignment{HardwareHash: deviceID, Job: protocol.Job{RunID: id, Steps: []protocol.Step{{ID: "check"}}}}}
	}
	assertCounts := func(summary string, iphone, android MenuPlatformStatus) {
		t.Helper()
		if view.Devices != summary || view.IPhone != iphone || view.Android != android {
			t.Fatalf("summary %q, iPhone %+v, Android %+v; expected %q, iPhone %+v, Android %+v", view.Devices, view.IPhone, view.Android, summary, iphone, android)
		}
	}
	var zero MenuPlatformStatus
	j := qualify("ios-work", phone.ID)
	menu.journal(&j) // Restored checkpoint, first inventory pending.
	assertCounts("", zero, zero)
	menu.inventory(nil, nil, nil)
	assertCounts("已连接 0 台设备 · 0 台工作中", zero, zero)

	usb := oppo
	usb.ConnectionID = "usb"
	oppo.ConnectionID = "wifi"
	devices := []protocol.Device{pixel, phone, usb, offline, oppo}
	menu.inventory(devices, nil, nil)
	ios := MenuPlatformStatus{Working: 1, Connected: 1, Names: "iPhone 11"}
	android := MenuPlatformStatus{Connected: 2, Names: "OPPO、Pixel"}
	assertCounts("已连接 3 台设备 · 1 台工作中", ios, android)

	wait := qualify("android-wait", oppo.ID)
	wait.HandoffUntil = 1
	menu.journal(&wait)
	android.Working = 1
	assertCounts("已连接 3 台设备 · 2 台工作中", ios, android)
	duplicate := qualify("old-android-work", oppo.ID)
	menu.journal(&duplicate)
	assertCounts("已连接 3 台设备 · 2 台工作中", ios, android)
	menu.finished(duplicate.Assignment.Job.RunID)
	wait.PausedFor = "locked"
	menu.journal(&wait)
	assertCounts("已连接 3 台设备 · 2 台工作中", ios, android)

	wait.PausedFor = "disconnected"
	menu.journal(&wait) // Checkpoint signal may precede the next inventory.
	android.Working = 0
	assertCounts("已连接 3 台设备 · 1 台工作中", ios, android)
	menu.inventory([]protocol.Device{phone, pixel}, nil, nil)
	android = MenuPlatformStatus{Connected: 1, Names: "Pixel"}
	assertCounts("已连接 2 台设备 · 1 台工作中", ios, android)

	ios.Working = 0
	for _, verdict := range []string{"passed", "failed", "blocked", "needs-review"} {
		j.Result = &protocol.Result{Verdict: verdict}
		menu.journal(&j)
		assertCounts("已连接 2 台设备 · 0 台工作中", ios, android)
	}
	menu.finished(j.Assignment.Job.RunID)
	menu.inventory(nil, nil, nil)
	assertCounts("已连接 0 台设备 · 0 台工作中", zero, zero)
}

func TestMenuEachWorkingPhoneShowsItsOwnVerifiedProgress(t *testing.T) {
	var view MenuStatus
	renders := 0
	m := NewMenuMonitor(func(s MenuStatus) { view = s; renders++ })
	phones := []protocol.Device{
		{ID: "usb-a", HardwareHash: "phone-a", Platform: protocol.IOS, Name: "iPhone", Model: "iPhone 16 Pro", Connection: "connected"},
		{ID: "wifi-a", HardwareHash: "phone-a", Platform: protocol.IOS, Name: "iPhone", Model: "iPhone 16 Pro", Connection: "connected"},
		{ID: "phone-b", Platform: protocol.IOS, Name: "iPhone 15", Connection: "connected"},
		{ID: "idle", Platform: protocol.Android, Name: "OPPO", Connection: "connected"},
	}
	m.inventory(phones, nil, nil)
	makeJob := func(id string, done int) Journal {
		return Journal{Assignment: protocol.Assignment{HardwareHash: id, Job: protocol.Job{RunID: id, CaseID: "登录",
			Steps: []protocol.Step{{ID: "a"}, {ID: "b", Prompt: "核对手机上的账号", CompletionDescription: "账号已核对"}, {ID: "c"}, {ID: "d"}},
		}}, Checkpoint: done}
	}
	a, b := makeJob("phone-a", 3), makeJob("phone-b", 1)
	m.journal(&a)
	m.journal(&b)
	if view.Devices != "已连接 3 台设备 · 2 台工作中" || len(view.Rows) != 2 {
		t.Fatal(view)
	}
	first, second := view.Rows[0], view.Rows[1]
	if first.Name != "iPhone 16 Pro" || first.Done != 3 || first.Total != 4 || first.Step != "d" ||
		second.Name != "iPhone 15" || second.Done != 1 || second.Total != 4 {
		t.Fatal(view.Rows)
	}
	before := renders
	m.inventory(phones, nil, nil)
	if renders != before {
		t.Fatal("identical inventory redrew progress")
	}
	b.HandoffUntil = 1
	m.journal(&b)
	if view.Rows[1].State != "handoff" || view.Rows[1].Done != 1 || view.Rows[1].Instruction != "核对手机上的账号" || view.Rows[1].Completion != "账号已核对" {
		t.Fatal(view.Rows)
	}
	b.PausedFor = "disconnected"
	m.journal(&b)
	if view.IPhone.Working != 1 || view.Rows[1].State != "disconnected" || view.Rows[1].Done != 1 {
		t.Fatal(view)
	}
	b.PausedFor = ""
	b.HandoffUntil = 0
	b.Checkpoint = 2
	m.journal(&b)
	if view.Rows[1].Done != 2 || view.Rows[1].Instruction != "" {
		t.Fatal(view.Rows)
	}
	m.finished("phone-a")
	m.finished("phone-b")
	if len(view.Rows) != 0 || view.Devices != "已连接 3 台设备 · 0 台工作中" {
		t.Fatal(view)
	}
}

func TestLegacyHandoffMenuDescribesActualProof(t *testing.T) {
	text := "已完成"
	for _, tc := range []struct {
		step protocol.Step
		want string
	}{
		{protocol.Step{Target: protocol.Locator{Using: "xpath", Value: `(//android.widget.EditText)[2][@focused="true"]`}}, "第 2 个输入框获得焦点，框内出现光标"},
		{protocol.Step{Target: protocol.Locator{Using: "xpath", Value: `//*[@text='首页' or @content-desc='首页'][count(//*[@text='首页' or @content-desc='首页'])=1]`}}, "页面上出现唯一一个标为「首页」的控件"},
		{protocol.Step{Target: protocol.Locator{Using: "xpath", Value: `//*[@label="主页" or @name="主页" or @value="主页"]`}}, "页面上出现唯一一个标为「主页」的控件"},
		{protocol.Step{ExpectedText: &text}, "目标控件可见，显示的文字为「已完成」"},
		{protocol.Step{Target: protocol.Locator{Using: "id", Value: "app/verified"}}, "页面上有且仅有一个可见控件符合 id「app/verified」"},
		{protocol.Step{Target: protocol.Locator{Using: "xpath", Value: `//*[@text='主页' or @focused='true']`}}, "页面上有且仅有一个可见控件符合 xpath「//*[@text='主页' or @focused='true']」"},
	} {
		if got := handoffMenuProof(tc.step); got != tc.want {
			t.Errorf("proof %q: got %q, want %q", tc.step.Target.Value, got, tc.want)
		}
	}
}

func TestMenuReturnsToDeviceReadinessAfterReporting(t *testing.T) {
	for _, verdict := range []string{"passed", "failed", "blocked", "inconclusive"} {
		t.Run(verdict, func(t *testing.T) {
			var view MenuStatus
			store := recoveryStore(t)
			store.Menu = NewMenuMonitor(func(s MenuStatus) { view = s })
			j := journal(step("login", "assertVisible"))
			device := protocol.Device{ID: j.Assignment.HardwareHash, Connection: "connected", Platform: protocol.Android, Name: "OPPO",
				Readiness: "ready", Screen: &protocol.Screen{Lock: "unlocked"}}
			store.Menu.inventory([]protocol.Device{device}, nil, nil)
			save := func() {
				t.Helper()
				if err := store.Save(&j); err != nil {
					t.Fatal(err)
				}
			}
			save()
			j.Result = &protocol.Result{Verdict: verdict, StepID: "login"}
			save()
			if view.Mode != "working" || view.Title != "正在回传结果" {
				t.Fatalf("expected result upload: %+v", view)
			}
			if err := store.Remove(j.Assignment.Job.RunID); err != nil {
				t.Fatal(err)
			}
			store.Menu.inventory([]protocol.Device{device}, nil, nil)
			if view.Mode != "idle" || view.Title != "设备就绪" || view.Badge != "" || view.Task != "" || view.Notice != "" || len(view.Rows) != 0 {
				t.Fatalf("the menu should show current device readiness only: %+v", view)
			}
			device.Screen.Lock = "locked"
			store.Menu.inventory([]protocol.Device{device}, nil, nil)
			if view.Title == "设备就绪" {
				t.Fatalf("a locked phone should not be shown as ready: %+v", view)
			}
		})
	}
}

func TestMenuKeepsPendingPhoneWhenAnotherDeviceRuns(t *testing.T) {
	var view MenuStatus
	m := NewMenuMonitor(func(s MenuStatus) { view = s })
	inventory := []protocol.Device{{ID: "iphone", Name: "iPhone 11", Connection: "connected"}, {ID: "oppo", Name: "OPPO", Connection: "connected"}}
	m.inventory(inventory, nil, nil)
	hold := Journal{Assignment: protocol.Assignment{HardwareHash: "oppo", Job: protocol.Job{RunID: "first", CaseID: "login", Steps: []protocol.Step{{ID: "focus", Prompt: "轻点验证码框", CompletionDescription: "框内出现光标"}}}}, HandoffUntil: 1}
	other := Journal{Assignment: protocol.Assignment{HardwareHash: "iphone", Job: protocol.Job{RunID: "second", CaseID: "iOS", Steps: []protocol.Step{{ID: "read"}, {ID: "read-again"}}}}}
	m.journal(&hold)
	m.journal(&other)
	other.Checkpoint++
	m.journal(&other)
	if view.Mode != "human" || view.Task != "设备 · OPPO" || view.Instruction != "轻点验证码框" || view.Completion != "框内出现光标" {
		t.Fatal(view)
	}
	// Real checkpoint pauses precede the next inventory poll.
	hold.PausedFor = "disconnected"
	m.journal(&hold)
	if view.Mode != "attention" || !strings.Contains(view.Title, "断开") || !strings.Contains(view.Hint, "OPPO") {
		t.Fatal(view)
	}
	hold.PausedFor = "locked"
	m.journal(&hold)
	if view.Mode != "human" || !strings.Contains(view.Title, "解锁") {
		t.Fatal(view)
	}
	hold.PausedFor = ""
	m.journal(&hold)
	m.inventory(inventory, errors.New("offline"), nil)
	if view.Mode != "human" || !strings.Contains(view.Title, "人工") || !strings.Contains(view.Hint, "重连") || view.Instruction != "轻点验证码框" {
		t.Fatal(view)
	}
	m.inventory(inventory, nil, nil)
	hold.HandoffUntil = 0
	hold.Result = &protocol.Result{Verdict: "needs-review"}
	m.journal(&hold)
	m.journal(&other)
	if view.Mode != "human" || view.Title != "等待复核" {
		t.Fatal(view)
	}
	m.finished("first")
	if view.Mode != "working" || view.Badge != "2/2" || view.Instruction != "" || view.Completion != "" {
		t.Fatal(view)
	}
}

func TestMenuReportedFailureDoesNotHideOtherDevice(t *testing.T) {
	var view MenuStatus
	menu := NewMenuMonitor(func(update MenuStatus) { view = update })
	phones := []protocol.Device{
		{ID: "phone-a", Name: "荣耀", Connection: "connected", Platform: protocol.Android},
		{ID: "phone-b", Name: "OPPO", Connection: "connected", Platform: protocol.Android},
	}
	menu.inventory(phones, nil, nil)
	job := func(phone, id string) Journal {
		return Journal{Assignment: protocol.Assignment{HardwareHash: phone, Job: protocol.Job{RunID: id, CaseID: id, Steps: []protocol.Step{{ID: "read"}}}}}
	}
	a, b := job(phones[0].ID, "profile-a"), job(phones[1].ID, "profile-b")
	menu.journal(&a)
	menu.journal(&b)
	a.Result = &protocol.Result{Verdict: "failed"}
	menu.journal(&a)
	menu.finished(a.Assignment.Job.RunID)
	if view.Mode != "working" || len(view.Rows) != 1 || view.Rows[0].Case != "profile-b" || view.Notice != "" {
		t.Fatalf("the other device should still be running: %+v", view)
	}
	b.HandoffUntil = 1
	menu.journal(&b)
	if view.Mode != "human" || view.Task != "设备 · OPPO" || view.Notice != "" {
		t.Fatalf("the other device should still get its handoff prompt: %+v", view)
	}
}

func TestMenuOffersRebindingOnlyForRejectedRunnerIdentity(t *testing.T) {
	var view MenuStatus
	m := NewMenuMonitor(func(s MenuStatus) { view = s })
	for _, c := range []int{401, 503, 403, 401, 200} {
		var err error
		if c != 200 {
			err = &cloud.StatusError{Operation: "heartbeat", Status: c}
		}
		m.inventory(nil, err, nil)
		if view.BindingRejected != (c == 401) {
			t.Fatalf("HTTP %d unexpected rebind state %v", c, view)
		}
	}
}
