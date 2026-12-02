//go:build darwin && cgo

package ios

/*
#include <notify.h>
#include <notify_keys.h>

static int registerNetworkChange(void) {
 int token = -1, changed;
 if (notify_register_check(kNotifySCNetworkChange, &token) != NOTIFY_STATUS_OK) return -1;
 notify_check(token, &changed);
 return token;
}
static int checkNetworkChange(int token) {
 int changed = 0;
 return token >= 0 && notify_check(token, &changed) == NOTIFY_STATUS_OK && changed;
}
*/
import "C"
import "sync"

var networkChangeToken = sync.OnceValue(func() C.int { return C.registerNetworkChange() })

// The OS coalesces these notifications. This records the observation time and
// a change in Mac network configuration, not an SSID or its cause.
func hostNetworkChanged() bool { return C.checkNetworkChange(networkChangeToken()) != 0 }
