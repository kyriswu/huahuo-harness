//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -fblocks -fobjc-arc
#cgo LDFLAGS: -framework AppKit -framework WebKit -framework ServiceManagement -framework UserNotifications
#include <stdlib.h>
void HarnessShowAdmin(const char *url);
int HarnessAdminViewOpen(void);
char *HarnessDesktopVersion(void);
int HarnessNotarizedAssessment(const void *data, size_t length);
int HarnessLoginStatus(void);
int HarnessSetLogin(int enabled);
int HarnessOpenLoginSettings(void);
void HarnessRequestNotifications(void);
void HarnessNotify(const char *title, const char *message);
*/
import "C"

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//export HarnessOpenLocalSettings
func HarnessOpenLocalSettings() {
	if app := application.Get(); app != nil {
		go application.InvokeSync(func() { focusLocalSettings(app) })
	}
}

func showAdmin(url string) {
	value := C.CString(url)
	defer C.free(unsafe.Pointer(value))
	C.HarnessShowAdmin(value)
}

func adminViewOpen() bool {
	return C.HarnessAdminViewOpen() != 0
}

func desktopBundleVersion() string {
	value := C.HarnessDesktopVersion()
	defer C.free(unsafe.Pointer(value))
	return C.GoString(value)
}

func isNotarizedDesktopPackage(output []byte) bool {
	if len(output) == 0 {
		return false
	}
	return C.HarnessNotarizedAssessment(unsafe.Pointer(&output[0]), C.size_t(len(output))) != 0
}

func loginStatus() string {
	switch int(C.HarnessLoginStatus()) {
	case 0:
		return "disabled"
	case 1:
		return "enabled"
	case 2:
		return "approval-required"
	default:
		return "unavailable"
	}
}

func setLogin(enabled bool) bool {
	if enabled {
		return C.HarnessSetLogin(1) != 0
	}
	return C.HarnessSetLogin(0) != 0
}

func openLoginSettings() bool { return C.HarnessOpenLoginSettings() != 0 }

func requestNotifications() { C.HarnessRequestNotifications() }

func notify(title, body string) {
	a, b := C.CString(title), C.CString(body)
	defer C.free(unsafe.Pointer(a))
	defer C.free(unsafe.Pointer(b))
	C.HarnessNotify(a, b)
}
