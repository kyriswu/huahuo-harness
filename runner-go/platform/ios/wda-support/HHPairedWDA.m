// Compiled into the team's XCTest runner. Process files only in its own cache.
#import <Foundation/Foundation.h>

@interface HHPairedWDA : NSObject <NSURLSessionTaskDelegate>
@property (nonatomic, strong) NSURL *root;
@property (nonatomic, strong) NSURL *channel;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic, strong) dispatch_source_t timer;
@property (nonatomic, strong) NSURLSession *session;
@property (nonatomic, assign) BOOL busy;
- (void)start;
- (void)stop;
@end

@implementation HHPairedWDA

static BOOL HHMatches(NSString *text, NSString *pattern)
{
  return [text isKindOfClass:NSString.class] && [text rangeOfString:pattern options:NSRegularExpressionSearch].length == text.length && text.length > 0;
}

static NSTimeInterval HHNowMs(void)
{
  return NSDate.date.timeIntervalSince1970 * 1000.0;
}

static BOOL HHRouteAllowed(NSString *method, NSString *path)
{
  if (![path isKindOfClass:NSString.class] || path.length > 256) return NO;
  if ([method isEqual:@"GET"] && [path isEqual:@"/status"]) return YES;
  if ([method isEqual:@"POST"] && [path isEqual:@"/session"]) return YES;
  NSArray<NSString *> *parts = [path componentsSeparatedByString:@"/"];
  if (parts.count < 3 || ![parts[0] isEqual:@""] || ![parts[1] isEqual:@"session"] ||
      !HHMatches(parts[2], @"^[A-Za-z0-9_-]{1,128}$")) return NO;
  if (parts.count == 3) return [method isEqual:@"GET"] || [method isEqual:@"DELETE"];
  NSString *tail = [[parts subarrayWithRange:NSMakeRange(3, parts.count - 3)] componentsJoinedByString:@"/"];
  if ([method isEqual:@"GET"] && [@[@"wda/activeAppInfo", @"wda/locked", @"wda/alert/buttons", @"alert/text", @"source?format=xml", @"screenshot", @"rotation", @"wda/screen", @"wda/screens", @"window/rect"] containsObject:tail]) return YES;
  if ([method isEqual:@"POST"] && [@[@"wda/apps/activate", @"wda/apps/launch", @"wda/apps/state", @"alert/accept", @"appium/settings", @"element", @"elements"] containsObject:tail]) return YES;
  if ([method isEqual:@"POST"] && parts.count == 7 && [parts[3] isEqual:@"wda"] && [parts[4] isEqual:@"element"] &&
      HHMatches(parts[5], @"^[A-Za-z0-9_-]{1,128}$") && [@[@"dragfromtoforduration", @"tap"] containsObject:parts[6]]) return YES;
  if (parts.count != 6 || ![parts[3] isEqual:@"element"] || !HHMatches(parts[4], @"^[A-Za-z0-9_-]{1,128}$")) return NO;
  return ([method isEqual:@"GET"] && [@[@"text", @"displayed", @"name", @"rect", @"screenshot"] containsObject:parts[5]]) ||
         ([method isEqual:@"POST"] && [@[@"click", @"value", @"elements"] containsObject:parts[5]]);
}

- (void)start
{
  NSDictionary *env = NSProcessInfo.processInfo.environment;
  if (![env[@"HARNESS_PAIRED_WDA"] isEqual:@"1"] || ![env[@"USE_IP"] isEqual:@"127.0.0.1"] ||
      ![env[@"USE_PORT"] isEqual:@"8100"]) return;
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *cache = [fm URLForDirectory:NSCachesDirectory inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:NULL];
  if (!cache) return;
  self.root = [cache URLByAppendingPathComponent:@"HarnessWDA" isDirectory:YES];
  NSString *generation = [[NSUUID.UUID.UUIDString stringByReplacingOccurrencesOfString:@"-" withString:@""] lowercaseString];
  self.channel = [self.root URLByAppendingPathComponent:generation isDirectory:YES];
  if (![fm createDirectoryAtURL:self.channel withIntermediateDirectories:YES attributes:@{NSFileProtectionKey:NSFileProtectionComplete} error:NULL]) return;

  // XCTest runs one test host per bundle. Its previous process may have been
  // disconnected without a teardown. Never consume a previous generation's work.
  NSDictionary *marker = @{@"version":@1, @"channel":generation, @"buttonCropTap":@YES};
  NSData *encoded = [NSJSONSerialization dataWithJSONObject:marker options:0 error:NULL];
  if (![encoded writeToURL:[self.root URLByAppendingPathComponent:@"active.json"]
                    options:NSDataWritingAtomic | NSDataWritingFileProtectionComplete error:NULL]) return;
  for (NSURL *entry in [fm contentsOfDirectoryAtURL:self.root includingPropertiesForKeys:nil options:0 error:NULL]) {
    if (![entry.lastPathComponent isEqual:generation] && HHMatches(entry.lastPathComponent, @"^[0-9a-f]{32}$")) {
      [fm removeItemAtURL:entry error:NULL];
    }
  }

  NSURLSessionConfiguration *cfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  cfg.URLCache = nil;
  cfg.HTTPCookieStorage = nil;
  cfg.URLCredentialStorage = nil;
  cfg.connectionProxyDictionary = @{};
  self.session = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:nil];
  self.queue = dispatch_queue_create("harness.wda.paired", DISPATCH_QUEUE_SERIAL);
  self.timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self.queue);
  __weak HHPairedWDA *weakSelf = self;
  dispatch_source_set_event_handler(self.timer, ^{ [weakSelf checkInbox]; });
  dispatch_source_set_timer(self.timer, DISPATCH_TIME_NOW, 125 * NSEC_PER_MSEC, 20 * NSEC_PER_MSEC);
  dispatch_resume(self.timer);
}

- (void)checkInbox
{
  if (self.busy || !self.timer) return;
  NSFileManager *fm = NSFileManager.defaultManager;
  NSArray<NSURL *> *entries = [fm contentsOfDirectoryAtURL:self.channel includingPropertiesForKeys:@[NSURLIsRegularFileKey, NSURLIsSymbolicLinkKey, NSURLFileSizeKey, NSURLContentModificationDateKey] options:0 error:NULL];
  for (NSURL *entry in entries) {
    NSString *key = entry.URLByDeletingPathExtension.lastPathComponent;
    if (!HHMatches(key, @"^[0-9a-f]{32}$")) continue;
    if ([entry.pathExtension isEqual:@"response"] || [entry.pathExtension isEqual:@"tmp"]) {
      NSDate *modified;
      if ([entry getResourceValue:&modified forKey:NSURLContentModificationDateKey error:NULL] && modified.timeIntervalSinceNow < -180) [fm removeItemAtURL:entry error:NULL];
      continue;
    }
    if (![entry.pathExtension isEqual:@"request"]) continue;
    NSDictionary *attrs = [entry resourceValuesForKeys:@[NSURLIsRegularFileKey, NSURLIsSymbolicLinkKey, NSURLFileSizeKey] error:NULL];
    if (![attrs[NSURLIsRegularFileKey] boolValue] || [attrs[NSURLIsSymbolicLinkKey] boolValue] || [attrs[NSURLFileSizeKey] unsignedLongLongValue] > (1U << 20)) {
      [fm removeItemAtURL:entry error:NULL];
      continue;
    }
    // Atomically claim it before any WDA input. A delayed response must never
    // result in the same action being dispatched a second time.
    NSURL *claimed = [self.channel URLByAppendingPathComponent:[key stringByAppendingString:@".claimed"]];
    if (![fm moveItemAtURL:entry toURL:claimed error:NULL]) continue;
    NSData *bytes = [NSData dataWithContentsOfURL:claimed];
    [fm removeItemAtURL:claimed error:NULL];
    NSDictionary *req = bytes ? [NSJSONSerialization JSONObjectWithData:bytes options:0 error:NULL] : nil;
    if (![req isKindOfClass:NSDictionary.class]) continue;
    NSString *method = req[@"method"], *path = req[@"path"];
    if (![req[@"expiresAtMs"] isKindOfClass:NSNumber.class]) continue;
    NSTimeInterval remaining = [req[@"expiresAtMs"] doubleValue] - HHNowMs();
    if (remaining <= 0 || remaining > 125000 || !HHRouteAllowed(method, path)) continue;
    NSMutableURLRequest *local = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:[@"http://127.0.0.1:8100" stringByAppendingString:path]]];
    local.HTTPMethod = method;
    local.timeoutInterval = MIN(120.0, remaining / 1000.0);
    if (req[@"body"] && req[@"body"] != NSNull.null) {
      if (![method isEqual:@"POST"] || ![req[@"body"] isKindOfClass:NSDictionary.class]) continue;
      local.HTTPBody = [NSJSONSerialization dataWithJSONObject:req[@"body"] options:0 error:NULL];
      [local setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    }
    self.busy = YES;
    NSURL *reply = [self.channel URLByAppendingPathComponent:[key stringByAppendingString:@".response"]];
    [[self.session dataTaskWithRequest:local completionHandler:^(NSData *body, NSURLResponse *resp, NSError *error) {
      dispatch_async(self.queue, ^{
        if (self.timer) {
          id json = nil;
          if (!error && body.length && body.length <= (6U << 20)) json = [NSJSONSerialization JSONObjectWithData:body options:0 error:NULL];
          BOOL received = !error && [resp isKindOfClass:NSHTTPURLResponse.class] && (!body.length || json);
          NSNumber *status = received ? @(((NSHTTPURLResponse *)resp).statusCode) : @503;
          NSMutableDictionary *result = [@{@"status":status, @"body":json ?: NSNull.null} mutableCopy];
          if (status.integerValue == 503) {
            NSString *reason = @"upstream-503";
            if (error) {
              reason = @"transport-error";
              if ([error.domain isEqual:NSURLErrorDomain]) {
                switch (error.code) {
                  case NSURLErrorTimedOut: reason = @"timeout"; break;
                  case NSURLErrorCannotConnectToHost: reason = @"connection-refused"; break;
                  case NSURLErrorNetworkConnectionLost: reason = @"connection-lost"; break;
                }
              }
            } else if (![resp isKindOfClass:NSHTTPURLResponse.class]) reason = @"non-http";
            else if (body.length > (6U << 20)) reason = @"oversize";
            else if (body.length && !json) reason = @"invalid-json";
            result[@"reason"] = reason;
          }
          NSData *data = [NSJSONSerialization dataWithJSONObject:result options:0 error:NULL];
          [data writeToURL:reply options:NSDataWritingAtomic | NSDataWritingFileProtectionComplete error:NULL];
        }
        self.busy = NO;
      });
    }] resume];
    return;
  }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))completionHandler
{
  (void)session; (void)task; (void)response; (void)request;
  completionHandler(nil);
}

- (void)stop
{
  if (!self.queue) return;
  dispatch_sync(self.queue, ^{
    if (self.timer) dispatch_source_cancel(self.timer);
    self.timer = nil;
    [self.session invalidateAndCancel];
    self.session = nil;
    [NSFileManager.defaultManager removeItemAtURL:self.channel error:NULL];
    NSURL *marker = [self.root URLByAppendingPathComponent:@"active.json"];
    NSData *bytes = [NSData dataWithContentsOfURL:marker];
    id active = bytes ? [NSJSONSerialization JSONObjectWithData:bytes options:0 error:NULL] : nil;
    if ([active isKindOfClass:NSDictionary.class] && [active[@"channel"] isEqual:self.channel.lastPathComponent]) {
      [NSFileManager.defaultManager removeItemAtURL:marker error:NULL];
    }
  });
}
@end
