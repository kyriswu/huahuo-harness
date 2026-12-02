//go:build darwin && cgo

#import <AppKit/AppKit.h>
#include <string.h>
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>

static NSString *DefaultPort(NSURL *url) {
    if (url.port != nil) {
        return url.port.stringValue;
    }
    return [url.scheme.lowercaseString isEqualToString:@"https"] ? @"443" : @"80";
}

static BOOL SameOrigin(NSURL *base, NSURL *url) {
    return url.user == nil && url.password == nil &&
        [base.scheme.lowercaseString isEqualToString:url.scheme.lowercaseString] &&
        [base.host.lowercaseString isEqualToString:url.host.lowercaseString] &&
        [DefaultPort(base) isEqualToString:DefaultPort(url)];
}

extern void HarnessOpenLocalSettings(void);

static BOOL IsAdminDocument(NSURL *configured, NSURL *current) {
    return SameOrigin(configured, current) && [configured.path isEqualToString:@"/admin"] &&
        [current.path isEqualToString:configured.path] && configured.query.length > 0 &&
        [current.query isEqualToString:configured.query];
}

@interface HarnessAdminController : NSObject <NSWindowDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler>
@property(nonatomic, strong) NSURL *origin;
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *webView;
@property(nonatomic, strong) WKContentWorld *settingsWorld;
@end

static HarnessAdminController *admin;

@implementation HarnessAdminController

- (instancetype)initWithOrigin:(NSURL *)origin {
    self = [super init];
    if (self == nil) {
        return nil;
    }
    _origin = origin;
    NSRect rect = NSMakeRect(0, 0, 1140, 760);
    _window = [[NSWindow alloc] initWithContentRect:rect
                                          styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                                    NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
                                            backing:NSBackingStoreBuffered defer:NO];
    _window.title = @"花火测试后台";
    _window.minSize = NSMakeSize(580, 460);
    _window.releasedWhenClosed = NO;
    _window.delegate = self;
    [_window center];

    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = WKWebsiteDataStore.defaultDataStore;
    configuration.userContentController = [[WKUserContentController alloc] init];
    // Page-world JavaScript has no message handler or Wails transport.
    _settingsWorld = [WKContentWorld worldWithName:@"HuahuoSettingsAction"];
    [configuration.userContentController addScriptMessageHandler:self contentWorld:_settingsWorld name:@"openLocalSettings"];
    _webView = [[WKWebView alloc] initWithFrame:rect configuration:configuration];
    _webView.navigationDelegate = self;
    _window.contentView = _webView;
    [_webView loadRequest:[NSURLRequest requestWithURL:origin]];
    return self;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if (!IsAdminDocument(self.origin, webView.URL)) {
        return;
    }
    NSString *script =
        @"(() => {"
         "const link = document.getElementById('desktop-local-settings');"
         "if (!link || link.tagName !== 'A' || link.getAttribute('href') !== 'huahuo-runner-local://settings') return;"
         "link.addEventListener('click', event => {"
           "event.preventDefault();"
           "if (event.isTrusted && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey"
               " && link.getAttribute('href') === 'huahuo-runner-local://settings')"
             "window.webkit.messageHandlers.openLocalSettings.postMessage(null);"
         "});"
         "link.hidden = false;"
         "})()";
    [webView evaluateJavaScript:script inFrame:nil inContentWorld:self.settingsWorld completionHandler:nil];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (message.webView == self.webView && message.world == self.settingsWorld && message.frameInfo.isMainFrame &&
        [message.name isEqualToString:@"openLocalSettings"] && [message.body isEqual:NSNull.null] &&
        IsAdminDocument(self.origin, self.webView.URL) && IsAdminDocument(self.origin, message.frameInfo.request.URL)) {
        HarnessOpenLocalSettings();
    }
}

- (void)windowWillClose:(NSNotification *)notification {
    [self.webView.configuration.userContentController removeScriptMessageHandlerForName:@"openLocalSettings" contentWorld:self.settingsWorld];
    [self.webView stopLoading];
    self.webView.navigationDelegate = nil;
    self.window.contentView = nil;
    self.window.delegate = nil;
    self.webView = nil;
    // Keep the closed NSWindow alive until AppKit finishes its close callback.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (admin == self) {
            admin = nil;
        }
    });
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *target = action.request.URL;
    if (@available(macOS 11.3, *)) {
        NSURL *blobOrigin = [target.scheme.lowercaseString isEqualToString:@"blob"]
            ? [NSURL URLWithString:[target.absoluteString substringFromIndex:5]] : nil;
        if (action.shouldPerformDownload &&
            (SameOrigin(self.origin, target) || SameOrigin(self.origin, blobOrigin))) {
            decide(WKNavigationActionPolicyDownload);
            return;
        }
    }
    if (SameOrigin(self.origin, target)) {
        if (action.targetFrame == nil) {
            decide(WKNavigationActionPolicyCancel);
            if (action.navigationType == WKNavigationTypeLinkActivated) {
                [webView loadRequest:action.request];
            }
            return;
        }
        decide(WKNavigationActionPolicyAllow);
        return;
    }
    decide(WKNavigationActionPolicyCancel);
    if (action.navigationType == WKNavigationTypeLinkActivated &&
        action.sourceFrame.isMainFrame && target.user == nil && target.password == nil &&
        [target.scheme.lowercaseString isEqualToString:@"https"] && target.host.length) {
        [NSWorkspace.sharedWorkspace openURL:target];
    }
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationResponse:(WKNavigationResponse *)navigation
        decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    if (!SameOrigin(self.origin, navigation.response.URL)) {
        decide(WKNavigationResponsePolicyCancel);
        return;
    }
    if (@available(macOS 11.3, *)) {
        NSHTTPURLResponse *http = [navigation.response isKindOfClass:[NSHTTPURLResponse class]]
            ? (NSHTTPURLResponse *)navigation.response : nil;
        NSString *disposition = [http valueForHTTPHeaderField:@"Content-Disposition"];
        if (!navigation.canShowMIMEType || [disposition.lowercaseString hasPrefix:@"attachment"]) {
            decide(WKNavigationResponsePolicyDownload);
            return;
        }
    }
    decide(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView navigationAction:(WKNavigationAction *)action
        didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    download.delegate = self;
}

- (void)webView:(WKWebView *)webView navigationResponse:(WKNavigationResponse *)response
        didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    download.delegate = self;
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
        suggestedFilename:(NSString *)name completionHandler:(void (^)(NSURL *))complete API_AVAILABLE(macos(11.3)) {
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = name.lastPathComponent;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse choice) {
        complete(choice == NSModalResponseOK ? panel.URL : nil);
    }];
}
@end

int HarnessAdminViewOpen(void) {
    return admin.webView != nil;
}

void HarnessShowAdmin(const char *url) {
    NSString *address = [[NSString alloc] initWithUTF8String:url];
    dispatch_async(dispatch_get_main_queue(), ^{
        NSURL *target = [NSURL URLWithString:address];
        if (target == nil) {
            return;
        }
        if (admin.webView == nil || ![admin.origin isEqual:target]) {
            [admin.window close];
            admin = [[HarnessAdminController alloc] initWithOrigin:target];
        }
        if (@available(macOS 14.0, *)) {
            [NSApp activate];
        } else {
            [NSApp activateIgnoringOtherApps:YES];
        }
        [admin.window makeKeyAndOrderFront:nil];
    });
}

static BOOL InstalledBundle(void) {
    return NSBundle.mainBundle.bundleIdentifier.length > 0 && [NSBundle.mainBundle.bundlePath.pathExtension isEqualToString:@"app"];
}

char *HarnessDesktopVersion(void) {
    @autoreleasepool {
        NSString *version = InstalledBundle() ? [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"] : nil;
        return [version isKindOfClass:NSString.class] ? strdup(version.UTF8String) : NULL;
    }
}

int HarnessNotarizedAssessment(const void *data, size_t length) {
    @autoreleasepool {
        NSData *output = [NSData dataWithBytes:data length:length];
        id decoded = [NSPropertyListSerialization propertyListWithData:output options:NSPropertyListImmutable format:NULL error:NULL];
        if (![decoded isKindOfClass:NSDictionary.class]) {
            return 0;
        }
        id verdict = decoded[@"assessment:verdict"];
        id authority = decoded[@"assessment:authority"];
        if (verdict != (__bridge id)kCFBooleanTrue || ![authority isKindOfClass:NSDictionary.class]) {
            return 0;
        }
        return [@"Notarized Developer ID" isEqual:authority[@"assessment:authority:source"]];
    }
}

int HarnessLoginStatus(void) {
    if (@available(macOS 13.0, *)) {
        if (InstalledBundle()) {
            return (int)SMAppService.mainAppService.status;
        }
    }
    return -1;
}

int HarnessSetLogin(int enabled) {
    if (@available(macOS 13.0, *)) {
        if (!InstalledBundle()) {
            return 0;
        }
        SMAppService *service = SMAppService.mainAppService;
        if (enabled && service.status == SMAppServiceStatusEnabled) {
            return 1;
        }
        if (!enabled && service.status == SMAppServiceStatusNotRegistered) {
            return 1;
        }
        NSError *error = nil;
        return enabled ? [service registerAndReturnError:&error] : [service unregisterAndReturnError:&error];
    }
    return 0;
}

int HarnessOpenLoginSettings(void) {
    if (@available(macOS 13.0, *)) {
        if (InstalledBundle()) {
            dispatch_async(dispatch_get_main_queue(), ^{
                [SMAppService openSystemSettingsLoginItems];
            });
            return 1;
        }
    }
    return 0;
}

@interface HarnessNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation HarnessNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification
        withCompletionHandler:(void (^)(UNNotificationPresentationOptions))complete {
    complete(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionSound);
}
@end

void HarnessRequestNotifications(void) {
    if (InstalledBundle()) {
        static HarnessNotificationDelegate *delegate;
        static dispatch_once_t once;
        dispatch_once(&once, ^{ delegate = [[HarnessNotificationDelegate alloc] init]; });
        UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
        [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
            completionHandler:^(BOOL granted, NSError *error) {}];
    }
}

void HarnessNotify(const char *title, const char *message) {
    if (!InstalledBundle()) {
        return;
    }
    NSString *name = [[NSString alloc] initWithUTF8String:title];
    NSString *body = [[NSString alloc] initWithUTF8String:message];
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus != UNAuthorizationStatusAuthorized) {
            return;
        }
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = name;
        content.body = body;
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
        [center addNotificationRequest:request withCompletionHandler:nil];
    }];
}
