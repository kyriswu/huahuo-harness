#import "../platform_darwin.m"

static int opened;
void HarnessOpenLocalSettings(void) { opened++; }

static void check(BOOL value, const char *message) {
    if (!value) { fprintf(stderr, "FAIL %s\n", message); exit(1); }
    fprintf(stderr, "PASS %s\n", message);
}

static void pump(NSTimeInterval seconds) {
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (end.timeIntervalSinceNow > 0) {
        @autoreleasepool {
            NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:0.01] inMode:NSDefaultRunLoopMode dequeue:YES];
            if (event) [NSApp sendEvent:event];
        }
    }
}

static id js(WKWebView *view, NSString *code) {
    __block BOOL done = NO;
    __block id result;
    [view evaluateJavaScript:code completionHandler:^(id value, NSError *error) {
        result = value;
        if (error) fprintf(stderr, "js: %s\n", error.localizedDescription.UTF8String);
        done = YES;
    }];
    for (int i = 0; i < 150 && !done; i++) pump(.02);
    if (!done) exit(3);
    return result;
}

static void waitPage(WKWebView *view) {
    for (int i = 0; i < 200; i++) {
        pump(.03);
        if (!view.loading && [js(view, @"!!document.getElementById('desktop-local-settings')") boolValue]) return;
    }
    exit(4);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 2) return 2;
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp finishLaunching];
        NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:argv[1]]];
        HarnessAdminController *controller = [[HarnessAdminController alloc] initWithOrigin:url];
        WKWebView *view = controller.webView;
        [controller.window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        waitPage(view);
        NSString *hidden = @"document.getElementById('desktop-local-settings').hidden";
        for (int i = 0; i < 20 && [js(view, hidden) boolValue]; i++) pump(.03);
        check(![js(view, hidden) boolValue], "embedded approved admin reveals action");
        check(![js(view, @"!!window.webkit?.messageHandlers?.openLocalSettings") boolValue], "no page-world message bridge");
        check([js(view, @"document.querySelector('iframe').contentDocument.getElementById('desktop-local-settings').hidden") boolValue], "action hidden in a same-origin iframe");
        js(view, @"document.getElementById('desktop-local-settings').click();location.href='huahuo-runner-local://settings';true");
        pump(.2);
        check(opened == 0 && [view.URL isEqual:url], "synthetic click and direct navigation do nothing");
        for (NSNumber *type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
            NSWindow *window = controller.window;
            NSPoint point = [view convertPoint:NSMakePoint(30, view.flipped ? 30 : view.bounds.size.height - 30) toView:nil];
            NSEvent *event = [NSEvent mouseEventWithType:type.integerValue location:point modifierFlags:0
                                          timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
                                             context:nil eventNumber:type.integerValue clickCount:1 pressure:1.0];
            [window sendEvent:event];
            pump(.1);
        }
        for (int i = 0; i < 20 && opened == 0; i++) pump(.03);
        check(opened == 1, "trusted native click opens one settings window");
        js(view, @"location.href = location.href.replace('127.0.0.1','localhost'); true");
        pump(.2);
        check([url isEqual:view.URL] && !view.loading && opened == 1, "unapproved origin navigation blocked");
        [view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"/other" relativeToURL:url]]];
        waitPage(view);
        check([js(view, hidden) boolValue], "other same-origin route does not expose action");
        [view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"/admin?desktopNode=other" relativeToURL:url]]];
        waitPage(view);
        check([js(view, hidden) boolValue], "another desktop node does not expose action");
        WKWebViewConfiguration *plainConfig = [WKWebViewConfiguration new];
        plainConfig.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        WKWebView *plain = [[WKWebView alloc] initWithFrame:NSMakeRect(0,0,640,500) configuration:plainConfig];
        [plain loadRequest:[NSURLRequest requestWithURL:url]];
        waitPage(plain);
        check([js(plain, hidden) boolValue], "ordinary browser remains hidden with desktopNode");
        [controller.window close];
    }
}
