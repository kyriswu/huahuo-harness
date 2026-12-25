package ios

import "testing"

func TestGoalSourceRequiresTargetAndOmitsSecureFields(t *testing.T) {
	raw := `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" bundleId="app.test" processId="42"><XCUIElementTypeWindow type="XCUIElementTypeWindow"><XCUIElementTypeButton type="XCUIElementTypeButton" label="返回" enabled="true" visible="true" x="1" y="2" width="10" height="12"/><XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" label="password" enabled="true" visible="true" x="1" y="30" width="10" height="12"/></XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`
	if _, err := goalControls(raw, "another.app"); err == nil {
		t.Fatal("foreign window")
	}
	items, err := goalControls(raw, "app.test")
	if err != nil || len(items) != 1 || items[0].Label != "返回" || !items[0].Tap {
		t.Fatal(items, err)
	}
}
