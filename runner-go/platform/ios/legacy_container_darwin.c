//go:build darwin && cgo

#include "legacy_container_darwin.h"
#include <CoreFoundation/CoreFoundation.h>
#include <dlfcn.h>
#include <pthread.h>

// MobileDevice ships with Apple's device support on macOS. Load it on demand
// so an Android-only Mac can run the same binary without this component.
static pthread_once_t frameworkOnce = PTHREAD_ONCE_INIT;
static int available;
#define MOBILE_FUNCTIONS(X) \
    X(CFArrayRef, AMDCreateDeviceList, (void)) \
    X(CFStringRef, AMDeviceCopyDeviceIdentifier, (const void *)) \
    X(int, AMDeviceGetInterfaceType, (const void *)) \
    X(int, AMDeviceConnect, (const void *)) \
    X(int, AMDeviceValidatePairing, (const void *)) \
    X(int, AMDeviceStartSession, (const void *)) \
    X(int, AMDeviceStopSession, (const void *)) \
    X(int, AMDeviceDisconnect, (const void *)) \
    X(int, AMDeviceCreateHouseArrestService, (const void *, CFStringRef, CFDictionaryRef, void **)) \
    X(int, AFCConnectionSetIOTimeout, (void *, unsigned int)) \
    X(int, AFCConnectionClose, (void *)) \
    X(int, AFCFileRefOpen, (void *, const char *, uint64_t, uint64_t *)) \
    X(int, AFCFileRefRead, (void *, uint64_t, void *, size_t *)) \
    X(int, AFCFileRefWrite, (void *, uint64_t, const void *, size_t)) \
    X(int, AFCFileRefClose, (void *, uint64_t)) \
    X(int, AFCRenamePath, (void *, const char *, const char *)) \
    X(int, AFCRemovePath, (void *, const char *))
#define DECLARE(type, name, args) static type (*name) args;
MOBILE_FUNCTIONS(DECLARE)

static void loadFramework(void) {
    void *lib = dlopen("/Library/Apple/System/Library/PrivateFrameworks/MobileDevice.framework/MobileDevice", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return;
#define LOAD(type, name, args) if (!(name = dlsym(lib, #name))) return;
    MOBILE_FUNCTIONS(LOAD)
    available = 1;
}

int hwOpenContainer(const char *udid, const char *bundle, void **container) {
    pthread_once(&frameworkOnce, loadFramework);
    if (!available) return -1;
    CFArrayRef devices = AMDCreateDeviceList();
    if (!devices) return -2;
    CFStringRef target = CFStringCreateWithCString(NULL, udid, kCFStringEncodingUTF8);
    const void *found = NULL;
    for (CFIndex i = 0; i < CFArrayGetCount(devices); i++) {
        const void *device = CFArrayGetValueAtIndex(devices, i);
        if (AMDeviceGetInterfaceType(device) != 2) continue; // Wi-Fi
        CFStringRef identifier = AMDeviceCopyDeviceIdentifier(device);
        int same = identifier && CFStringCompare(identifier, target, kCFCompareCaseInsensitive) == kCFCompareEqualTo;
        if (identifier) CFRelease(identifier);
        if (!same) continue;
        if (found) { found = NULL; break; }
        found = device;
    }
    CFRelease(target);
    int status = -2;
    if (found && (status = AMDeviceConnect(found)) == 0) {
        status = AMDeviceValidatePairing(found);
        if (status == 0 && (status = AMDeviceStartSession(found)) == 0) {
            CFStringRef bundleID = CFStringCreateWithCString(NULL, bundle, kCFStringEncodingUTF8);
            // VendContainer is the default. Do not fall back to shared Documents.
            status = AMDeviceCreateHouseArrestService(found, bundleID, NULL, container);
            CFRelease(bundleID);
            AMDeviceStopSession(found);
        }
        AMDeviceDisconnect(found);
    }
    CFRelease(devices);
    if (!status && *container) AFCConnectionSetIOTimeout(*container, 3);
    return status;
}

int hwOpenFile(void *c, const char *p, uint64_t mode, uint64_t *f) { return AFCFileRefOpen(c,p,mode,f); }
int hwWriteFile(void *c, uint64_t f, const void *b, size_t n) { return AFCFileRefWrite(c,f,b,n); }
int hwReadFile(void *c, uint64_t f, void *b, size_t *n) { return AFCFileRefRead(c,f,b,n); }
int hwCloseFile(void *c, uint64_t f) { return AFCFileRefClose(c,f); }
int hwRename(void *c, const char *from, const char *to) { return AFCRenamePath(c,from,to); }
int hwRemove(void *c, const char *path) { return AFCRemovePath(c,path); }
void hwCloseContainer(void *c) { AFCConnectionClose(c); }
