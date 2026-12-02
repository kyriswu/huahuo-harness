//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework IOKit -framework CoreFoundation
#include <IOKit/pwr_mgt/IOPMLib.h>

static IOReturn holdRunnerAwake(IOPMAssertionID *assertion) {
    return IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep,
                                      kIOPMAssertionLevelOn, CFSTR("Huahuo Harness Runner"), assertion);
}
*/
import "C"

func nativeIdleSleepAssertion() func() {
	var assertion C.IOPMAssertionID
	if C.holdRunnerAwake(&assertion) != C.kIOReturnSuccess {
		return nil
	}
	return func() { C.IOPMAssertionRelease(assertion) }
}
