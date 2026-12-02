package android

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"slices"
	"strings"
	"sync"
	"testing"
)

const testController = "com.google.android.permissioncontroller"
const grantActivity = testController + "/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity"
const grantAction = "android.content.pm.action.REQUEST_PERMISSIONS"

func surfaceDump(activity, caller, action string) string {
	record := "ActivityRecord{12345 u0 " + activity + " t54}"
	return "topResumedActivity=" + record + "\n  * Hist #0: " + record +
		"\n    launchedFromUid=10001 launchedFromPackage=" + caller + " userId=0\n    Intent { act=" + action + " cmp=" + activity + " }\n"
}

func TestSystemSurfaceRejectsOtherRequesterStaleHistoryAndCreatePicker(t *testing.T) {
	dump := surfaceDump(grantActivity, appID, grantAction)
	for _, tc := range []struct {
		dump, kind string
		want       bool
	}{
		{dump, "permission", true},
		{strings.Replace(dump, "Hist #0: ActivityRecord{12345", "Hist #0: ActivityRecord{ffff", 1), "permission", false},
		{surfaceDump(grantActivity, "other.app", grantAction) + strings.SplitAfter(dump, "\n")[1] + "launchedFromPackage=" + appID, "permission", false},
		{surfaceDump(grantActivity, appID, "android.intent.action.MAIN"), "permission", false},
		{surfaceDump("com.android.documentsui/.picker.PickActivity", appID, "android.intent.action.CREATE_DOCUMENT"), "file", false},
		{surfaceDump("com.android.documentsui/.picker.PickActivity", appID, "android.intent.action.OPEN_DOCUMENT"), "file", true},
		{surfaceDump("com.android.providers.media.module/com.android.providers.media.photopicker.PhotoPickerActivity", appID, "android.provider.action.PICK_IMAGES"), "photo", true},
	} {
		if _, got := resumedSurface([]byte(tc.dump), appID, tc.kind); got != tc.want {
			t.Errorf("activity evidence %s got %v", tc.dump, got)
		}
	}
}

func TestScopedAndroidPermissionReadsChoosesAndMasksScreenshot(t *testing.T) {
	const title = "Allow Demo to use the camera?"
	dump := surfaceDump(grantActivity, appID, grantAction)
	node := func(id, label, box string, clickable bool) string {
		return fmt.Sprintf(`<node resource-id="%s:id/%s" package="%s" text="%s" enabled="true" clickable="%t" bounds="%s"/>`, testController, id, testController, label, clickable, box)
	}
	xml := "<hierarchy>" + node("permission_message", title, "[10,10][70,30]", false) + node("permission_allow_button", "Allow", "[10,50][70,70]", true) + node("permission_deny_button", "Deny", "[10,80][70,99]", true) + "</hierarchy>"
	frame := image.NewRGBA(image.Rect(0, 0, 100, 120))
	draw.Draw(frame, frame.Bounds(), image.NewUniform(color.RGBA{R: 12, G: 34, B: 56, A: 255}), image.Point{}, draw.Src)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, frame); err != nil {
		t.Fatal(err)
	}
	f := fixture{serial: testSerial}
	driver := f.driver()
	var mu sync.Mutex
	taps := 0
	changeOnCapture := false
	var locationTaps []string
	var afterRadio string
	driver.options.Run = func(ctx context.Context, limit int, bin string, args ...string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		cmd := strings.Join(args, " ")
		switch cmd {
		case "-t 41 shell dumpsys activity activities":
			return []byte(dump), nil
		case "-t 41 shell pm list packages -s " + testController:
			return []byte("package:" + testController), nil
		case "-t 41 shell dumpsys window displays":
			return []byte("Display: mDisplayId=0\n cur=100x120\n mCurrentFocus=Window{ccc u0 " + grantActivity + "}"), nil
		case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
			return []byte(xml), nil
		case "-t 41 shell dumpsys power":
			return []byte("Display Power: state=ON"), nil
		case "-t 41 shell dumpsys trust":
			return nil, nil
		case "-t 41 shell dumpsys window policy":
			return []byte("KeyguardServiceDelegate:\n showing=false\n"), nil
		case "-t 41 shell input tap 75 32":
			locationTaps = append(locationTaps, "approximate")
			xml = afterRadio
			return nil, nil
		case "-t 41 shell input tap 40 60":
			locationTaps = append(locationTaps, "grant")
			return nil, nil
		case "-t 41 shell input tap 40 89":
			taps++
			return nil, nil
		case "-t 41 exec-out screencap -p":
			if changeOnCapture {
				dump = surfaceDump(grantActivity, "other.app", grantAction)
			}
			return encoded.Bytes(), nil
		}
		return f.run(ctx, limit, bin, args...)
	}
	ctx := context.Background()
	s, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	text, labels, err := s.PermissionDialog(ctx, appID, "")
	if err != nil || text != title || !slices.Equal(labels, []string{"Allow", "Deny"}) {
		t.Fatalf("prompt %q %v %v", text, labels, err)
	}
	if err := s.ChoosePermission(ctx, appID, title, "Deny", ""); err != nil || taps != 1 {
		t.Fatal("exact denial", err, taps)
	}
	if err := s.ChoosePermission(ctx, appID, title, "deny", ""); err == nil || taps != 1 {
		t.Fatal("inexact label", err, taps)
	}
	shot, err := s.PermissionScreenshot(ctx, appID, title)
	if err != nil {
		t.Fatal(err)
	}
	crop, err := png.Decode(bytes.NewReader(shot))
	if err != nil || crop.Bounds().Size() != image.Pt(60, 89) {
		t.Fatalf("crop %v", err)
	}
	if color.RGBAModel.Convert(crop.At(0, 28)) != color.RGBAModel.Convert(color.White) || color.RGBAModel.Convert(crop.At(0, 0)) != color.RGBAModel.Convert(frame.At(10, 10)) {
		t.Fatal("private gap leaked or known text lost")
	}
	changeOnCapture = true
	if leaked, err := s.PermissionScreenshot(ctx, appID, title); err == nil || leaked != nil {
		t.Fatal("screenshot survived requester switch")
	}
	if err := s.ChoosePermission(ctx, appID, title, "Deny", ""); err == nil || taps != 1 {
		t.Fatal("foreign requester was tapped")
	}
	t.Run("location precision is checked before the grant", func(t *testing.T) {
		dump = surfaceDump(grantActivity, appID, grantAction)
		changeOnCapture = false
		const heading = "Allow Demo to access this device's location?"
		const allow = "While using the app"
		radio := func(id, label, box string, checked bool) string {
			return strings.Replace(node(id, label, box, true), "<node ", fmt.Sprintf(`<node class="android.widget.RadioButton" checkable="true" checked="%t" `, checked), 1)
		}
		tree := func(precise bool) string {
			return "<hierarchy>" + node("permission_message", heading, "[10,5][90,18]", false) +
				radio("permission_location_accuracy_radio_fine", "Precise", "[4,20][48,44]", precise) +
				radio("permission_location_accuracy_radio_coarse", "Approximate", "[52,20][98,44]", !precise) +
				node("permission_allow_foreground_only_button", allow, "[10,50][70,70]", true) +
				node("permission_deny_button", "Deny", "[10,80][70,99]", true) + "</hierarchy>"
		}
		xml = tree(true)
		_, labels, err := s.PermissionDialog(ctx, appID, "")
		if err != nil || !slices.Equal(labels, []string{"Deny"}) {
			t.Fatal("unscoped grant offered", labels, err)
		}
		if err := s.ChoosePermission(ctx, appID, heading, allow, ""); err == nil || len(locationTaps) != 0 {
			t.Fatal("implicit grant", err, locationTaps)
		}
		if shot, err := s.PermissionScreenshot(ctx, appID, heading); err == nil || len(shot) != 0 {
			t.Fatal("incomplete frame offered to vision")
		}
		if err := s.ChoosePermission(ctx, appID, heading, "Deny", ""); err != nil || taps != 2 {
			t.Fatal("denial did not work", err)
		}
		xml = "<hierarchy>" + node("permission_message", heading, "[10,5][90,18]", false) +
			node("permission_allow_foreground_only_button", allow, "[10,50][70,70]", true) + "</hierarchy>"
		_, labels, err = s.PermissionDialog(ctx, appID, "approximate")
		if err != nil || len(labels) != 0 || s.ChoosePermission(ctx, appID, heading, allow, "approximate") == nil || len(locationTaps) != 0 {
			t.Fatal("location grant without a native precision control", labels, locationTaps, err)
		}

		for _, tc := range []struct {
			name, accuracy, after string
			ok                    bool
			taps                  []string
		}{
			{"already selected", "precise", tree(true), true, []string{"grant"}},
			{"switch and verify", "approximate", tree(false), true, []string{"approximate", "grant"}},
			{"selection did not change", "approximate", tree(true), false, []string{"approximate"}},
			{"unknown native selector", "approximate", "", false, nil},
		} {
			t.Run(tc.name, func(t *testing.T) {
				locationTaps = nil
				xml, afterRadio = tree(true), tc.after
				if tc.after == "" {
					xml = strings.Replace(xml, "permission_location_accuracy_radio_coarse", "custom_accuracy", 1)
				}
				err := s.ChoosePermission(ctx, appID, heading, allow, tc.accuracy)
				if (err == nil) != tc.ok || !slices.Equal(locationTaps, tc.taps) {
					t.Fatal("incorrect grant sequence", locationTaps, err)
				}
			})
		}
	})
}

func TestPickerMatchesOnlyNamedNativeItemInsideVisibleGrid(t *testing.T) {
	const owner = "com.android.documentsui"
	frame := systemSurface{owner: owner, screen: image.Pt(500, 500)}
	nodes := []Node{
		{ResourceID: owner + ":id/dir_list", Parent: -1},
		{Parent: 0, Clickable: true},
		{Parent: 1, ClassName: "android.widget.TextView", ResourceID: "android:id/title", Text: "fixture.pdf"},
		{Parent: -1, ClassName: "android.widget.TextView", ResourceID: "android:id/title", Text: "fixture.pdf", Clickable: true},
	}
	for i := range nodes {
		nodes[i].PackageName = owner
		nodes[i].Visible = true
		nodes[i].Enabled = true
		nodes[i].Bounds = Bounds{10, 20, 80, 50}
	}
	if got := pickerTargets(frame, nodes, "file", "fixture.pdf"); len(got) != 1 || got[0] != nodes[2] {
		t.Fatalf("matches: %+v", got)
	}
	if got := pickerTargets(frame, append(nodes, nodes[2]), "file", "fixture.pdf"); len(got) != 2 {
		t.Fatal("duplicate item collapsed")
	}
	for _, label := range []string{"", "fixture", "../fixture.pdf"} {
		if got := pickerTargets(frame, nodes, "file", label); len(got) != 0 {
			t.Fatal("unsafe match", label)
		}
	}
}

func TestMIUIPermissionMatchesRedmiAuthManagerAndOnlyDirectNativeButtons(t *testing.T) {
	const activity = miuiController + "/com.android.packageinstaller.permission.ui.GrantPermissionsActivity"
	dump := strings.Replace(surfaceDump(activity, appID, grantAction), "Hist #0", "Hist  #1", 1)
	if _, ok := resumedSurface([]byte(dump), appID, "permission"); !ok {
		t.Fatal("Redmi spaced Hist entry not recognized")
	}
	title := "是否允许“Harness QA Surface”使用麦克风进行录音"
	nodes := []Node{
		{ClassName: "android.widget.FrameLayout", Parent: -1},
		{ClassName: "android.widget.FrameLayout", ResourceID: miuiController + ":id/dialog_root_view", Parent: 0},
		{ClassName: "android.widget.TextView", ResourceID: miuiController + ":id/alertTitle", Text: title, Parent: 1},
		{ClassName: "android.widget.Button", Text: "拒绝", Parent: 1, Clickable: true},
		{ClassName: "android.widget.Button", Text: "本次使用允许", Parent: 1, Clickable: true},
		{ClassName: "android.widget.Button", Text: "仅在使用中允许", Parent: 1, Clickable: true},
		{ClassName: "android.widget.Button", Text: "拒绝", Parent: 0, Clickable: true},
	}
	for i := range nodes {
		nodes[i].PackageName = miuiController
		nodes[i].Visible = true
		nodes[i].Enabled = true
		nodes[i].Bounds = Bounds{10, i*10 + 1, 100, i*10 + 9}
	}
	d := readDialog(nodes, miuiController)
	if d == nil || d.Text != title || len(d.Buttons) != 3 || !d.Contains(nodes[4]) || d.Contains(nodes[6]) {
		t.Fatal("wrong MIUI dialog root or members")
	}
	nodes[4].Parent = 0
	d = readDialog(nodes, miuiController)
	if d == nil || len(d.Buttons) != 2 || d.Contains(nodes[4]) {
		t.Fatal("out-of-dialog button selected")
	}
	f := fixture{serial: testSerial}
	driver := f.driver()
	location := "package:/system_ext/priv-app/AuthManager/AuthManager.apk"
	resolved := activity
	driver.options.Run = func(ctx context.Context, limit int, bin string, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "-t 41 shell pm path " + miuiController:
			return []byte(location), nil
		case "-t 41 shell cmd package resolve-activity --brief --user current -a " + grantAction + " -p " + miuiController:
			return []byte("priority=0\n" + resolved), nil
		}
		return f.run(ctx, limit, bin, args...)
	}
	ctx := context.Background()
	s, err := driver.Bind(ctx, service, AndroidHardwareHash(testSerial))
	if err != nil {
		t.Fatal(err)
	}
	check := func(want bool) {
		ok, err := s.miuiPermissionAuthority(ctx, activity)
		if err != nil || ok != want {
			t.Fatalf("MIUI auth %t %v", ok, err)
		}
	}
	check(true)
	resolved = testController + "/.GrantPermissionsActivity"
	check(false)
	resolved = activity
	location = "package:/data/app/other/base.apk"
	check(false)
}

func TestForwardedAndroidFilePickerRequiresSystemPickerAndOriginalResultTarget(t *testing.T) {
	const owner = "com.android.documentsui"
	const relay = "com.coloros.filemanager"
	const activity = owner + "/.picker.PickActivity"
	for _, tc := range []struct {
		name, action, receiver string
		system, visible        bool
	}{
		{"system forwards back to the same app and task", "OPEN_DOCUMENT", "u0 " + appID + "/.Main t54", true, true},
		{"picker is not a system package", "OPEN_DOCUMENT", "u0 " + appID + "/.Main t54", false, false},
		{"no return target", "OPEN_DOCUMENT", "", true, false},
		{"returns to another app", "OPEN_DOCUMENT", "u0 other.app/.Main t54", true, false},
		{"another user", "OPEN_DOCUMENT", "u10 " + appID + "/.Main t54", true, false},
		{"another task", "OPEN_DOCUMENT", "u0 " + appID + "/.Main t55", true, false},
		{"creating a document is outside selection", "CREATE_DOCUMENT", "u0 " + appID + "/.Main t54", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dump := surfaceDump(activity, relay, "android.intent.action."+tc.action)
			if tc.receiver != "" {
				dump += "    resultTo=ActivityRecord{abc12 " + tc.receiver + "} resultWho=null resultCode=21\n"
			}
			f := fixture{serial: testSerial}
			driver := f.driver()
			driver.options.Run = func(ctx context.Context, limit int, bin string, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "-t 41 shell dumpsys activity activities":
					return []byte(dump), nil
				case "-t 41 shell pm list packages -s " + owner:
					if tc.system {
						return []byte("package:" + owner), nil
					}
					return nil, nil
				case "-t 41 shell dumpsys window displays":
					return []byte("Display: mDisplayId=0\n cur=100x120\n mCurrentFocus=Window{ccc u0 " + activity + "}"), nil
				case "-t 41 shell dumpsys power":
					return []byte("Display Power: state=ON"), nil
				case "-t 41 shell dumpsys trust":
					return nil, nil
				case "-t 41 shell dumpsys window policy":
					return []byte("KeyguardServiceDelegate:\n showing=false\n"), nil
				case "-t 41 exec-out uiautomator dump --compressed /dev/stdout":
					t.Error("automatic control inspection on a forwarded picker")
				}
				return f.run(ctx, limit, bin, args...)
			}
			s, err := driver.Bind(t.Context(), service, AndroidHardwareHash(testSerial))
			if err != nil {
				t.Fatal(err)
			}
			visible, matches, err := s.PickerItems(t.Context(), appID, "file", "fixture.txt")
			if err != nil || visible != tc.visible || matches != 0 {
				t.Fatalf("visible=%v matches=%d err=%v", visible, matches, err)
			}
			if err := s.ChoosePickerItem(t.Context(), appID, "file", "fixture.txt"); err != ErrLocator {
				t.Fatalf("forwarded picker offered automatic selection: %v", err)
			}
			if tc.visible {
				// The same activity can gain a new request before a pending tap.
				direct, ok := resumedSurface([]byte(surfaceDump(activity, appID, "android.intent.action.OPEN_DOCUMENT")), appID, "file")
				if !ok || direct.forwarded {
					t.Fatal("missing original direct picker")
				}
				if err := s.tapSurface(t.Context(), appID, "file", direct, Bounds{0, 0, 10, 10}); err != ErrForeground {
					t.Fatalf("dispatch accepted the relayed request: %v", err)
				}
			}
		})
	}
}
