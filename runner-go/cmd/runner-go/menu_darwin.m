//go:build darwin && cgo

#import <AppKit/AppKit.h>
#import <os/log.h>

extern void HHCheckForUpdate(void);
extern void HHBindRunner(void);
extern void HHRefreshPendingBinding(int wasPending);

// macOS tints the alpha mask for light, dark and selected menu backgrounds.
static NSImage *HHStatusGlyph(NSImage *logo, NSString *mode) {
    BOOL working = [mode isEqualToString:@"working"];
    BOOL warning = [mode isEqualToString:@"attention"];
    BOOL badged = working || warning;
    BOOL human = [mode isEqualToString:@"human"];
    NSImage *palm = human ? [NSImage imageWithSystemSymbolName:@"hand.raised.fill" accessibilityDescription:nil] : nil;
    NSImage *glyph = [NSImage imageWithSize:NSMakeSize(20, 20) flipped:NO drawingHandler:^BOOL(NSRect bounds) {
        [NSGraphicsContext saveGraphicsState];
        if (palm) {
            NSSize size = palm.size;
            CGFloat scale = 18 / MAX(size.width, size.height);
            NSRect hand = NSMakeRect((20 - size.width * scale) / 2, (20 - size.height * scale) / 2, size.width * scale, size.height * scale);
            [palm drawInRect:hand];
        } else {
            NSRect base = badged ? NSMakeRect(-0.5, 1.5, 18, 18) : bounds;
            [logo drawInRect:base];
            if (badged) {
                NSRect badge = NSMakeRect(9, 0.5, 10.5, 10.5);
                [NSGraphicsContext saveGraphicsState];
                [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(badge, -1, -1)] addClip];
                NSRectFillUsingOperation(bounds, NSCompositingOperationClear);
                [NSGraphicsContext restoreGraphicsState];
                [NSColor.blackColor setFill];
                [[NSBezierPath bezierPathWithOvalInRect:badge] fill];
                CGContextRef cg = NSGraphicsContext.currentContext.CGContext;
                CGContextSetBlendMode(cg, kCGBlendModeClear);
                if (working) {
                    NSBezierPath *play = [NSBezierPath bezierPath];
                    [play moveToPoint:NSMakePoint(12.65, 3.1)];
                    [play lineToPoint:NSMakePoint(16.85, 5.75)];
                    [play lineToPoint:NSMakePoint(12.65, 8.4)];
                    [play closePath];
                    [play fill];
                } else {
                    [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(13.35, 5.2, 1.8, 4.3) xRadius:0.85 yRadius:0.85] fill];
                    [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(13.35, 2.35, 1.8, 1.8)] fill];
                }
            }
        }
        [NSGraphicsContext restoreGraphicsState];
        return YES;
    }];
    glyph.template = YES;
    return glyph;
}

// Keep the system menu's material, tracking and keyboard shortcuts. Only its
// read-only status and progress rows need a custom layout.
static const CGFloat HHMenuWidth = 326;
static const CGFloat HHInset = 14;

@interface HHMenuRow : NSView
@end
@implementation HHMenuRow
- (BOOL)isFlipped { return YES; }
@end

@interface HHTrack : NSView
@property(nonatomic) double fraction;
@property(nonatomic,strong) NSColor *tint;
@end
@implementation HHTrack
- (void)drawRect:(NSRect)dirty {
    NSRect r = self.bounds;
    CGFloat radius = NSHeight(r) / 2;
    [NSColor.quaternaryLabelColor setFill];
    [[NSBezierPath bezierPathWithRoundedRect:r xRadius:radius yRadius:radius] fill];
    if (self.fraction <= 0) return;
    r.size.width *= self.fraction;
    [self.tint setFill];
    [[NSBezierPath bezierPathWithRoundedRect:r xRadius:MIN(radius, NSWidth(r)/2) yRadius:radius] fill];
}
@end

static HHMenuRow *HHRow(CGFloat height) {
    HHMenuRow *v = [[HHMenuRow alloc] initWithFrame:NSMakeRect(0, 0, HHMenuWidth, height)];
    v.autoresizingMask = NSViewWidthSizable;
    return v;
}
static NSTextField *HHLabel(NSString *text, CGFloat size, NSFontWeight weight, NSColor *color, NSRect frame) {
    NSTextField *field = [NSTextField labelWithString:text];
    field.font = [NSFont systemFontOfSize:size weight:weight];
    field.textColor = color;
    field.lineBreakMode = NSLineBreakByTruncatingTail;
    field.frame = frame;
    return field;
}
static CGFloat HHWrappedText(NSView *view, NSString *text, CGFloat y, NSColor *color) {
    if (!text.length) return y;
    NSTextField *field = [NSTextField wrappingLabelWithString:text];
    field.font = [NSFont systemFontOfSize:12.5];
    field.textColor = color;
    CGFloat width = NSWidth(view.bounds) - 2 * HHInset;
    CGFloat height = ceil([field.cell cellSizeForBounds:NSMakeRect(0, 0, width, CGFLOAT_MAX)].height) + 1;
    field.frame = NSMakeRect(HHInset, y, width, height);
    field.autoresizingMask = NSViewWidthSizable;
    [view addSubview:field];
    return y + height + 3;
}
static NSString *HHPlatformTip(NSString *platform, NSDictionary *counts) {
    NSString *names = counts[@"Names"];
    return [NSString stringWithFormat:@"%@　%@ / %@ 台工作中%@", platform, counts[@"Working"] ?: @0,
        counts[@"Connected"] ?: @0, names.length ? [@" · " stringByAppendingString:names] : @""];
}

static NSView *HHSummary(NSString *title, NSString *connected, NSString *mode) {
    HHMenuRow *row = HHRow(40);
    NSTextField *right = HHLabel(connected, 14, NSFontWeightRegular, NSColor.secondaryLabelColor, NSZeroRect);
    CGFloat trailing = connected.length ? 119 : 0;
    right.frame = NSMakeRect(HHMenuWidth-HHInset-trailing, 9, trailing, 22);
    right.alignment = NSTextAlignmentRight;
    right.autoresizingMask = NSViewMinXMargin;
    [row addSubview:right];
    CGFloat left = HHInset + 27;
    NSTextField *primary = HHLabel(title, 16, NSFontWeightSemibold, NSColor.labelColor,
        NSMakeRect(left, 7, HHMenuWidth-left-HHInset-trailing-5, 25));
    primary.autoresizingMask = NSViewWidthSizable;
    [row addSubview:primary];
    // Center the dot on the title's visible letters using the font baseline and cap height.
    CGFloat textCenterY = NSMinY(primary.frame) + primary.firstBaselineOffsetFromTop - ceil(primary.font.capHeight) / 2;
    const CGFloat dotSize = 11;
    NSImageView *dot = [NSImageView imageViewWithImage:[NSImage imageWithSystemSymbolName:@"circle.fill" accessibilityDescription:nil]];
    dot.contentTintColor = [mode isEqualToString:@"working"] ? NSColor.systemBlueColor :
        [mode isEqualToString:@"human"] ? NSColor.systemOrangeColor :
        [mode isEqualToString:@"attention"] ? NSColor.systemRedColor : NSColor.secondaryLabelColor;
    dot.frame = NSMakeRect(HHInset + 7, textCenterY - dotSize / 2, dotSize, dotSize);
    [dot setAccessibilityElement:NO];
    [row addSubview:dot];
    return row;
}

static NSView *HHDeviceView(NSDictionary *device, NSString **description) {
    NSInteger total = MAX(0, [device[@"Total"] integerValue]);
    NSInteger done = MIN(total, MAX(0, [device[@"Done"] integerValue]));
    NSString *name = [device[@"Name"] length] ? device[@"Name"] : @"测试设备";
    NSString *state = device[@"State"];
    NSString *percent = total ? [NSString stringWithFormat:@"%ld%%", (long)((100 * done + total / 2) / total)] : @"—";
    HHMenuRow *row = HHRow(26);
    BOOL installing = [state isEqualToString:@"install"];
    CGFloat nameWidth = installing ? HHMenuWidth - 2 * HHInset : 119;
    CGFloat barX = HHInset + nameWidth + 7, valueWidth = 46;
    NSTextField *label = HHLabel(name, 15, NSFontWeightMedium, NSColor.labelColor, NSMakeRect(HHInset, 2, nameWidth, 22));
    [row addSubview:label];
    if (!installing) {
        NSTextField *value = HHLabel(percent, 14, NSFontWeightRegular, NSColor.secondaryLabelColor,
            NSMakeRect(HHMenuWidth-HHInset-valueWidth, 2, valueWidth, 22));
        value.font = [NSFont monospacedDigitSystemFontOfSize:14 weight:NSFontWeightRegular];
        value.alignment = NSTextAlignmentRight;
        value.autoresizingMask = NSViewMinXMargin;
        [row addSubview:value];
        HHTrack *bar = [[HHTrack alloc] initWithFrame:NSMakeRect(barX, 10, NSMinX(value.frame)-barX-10, 5.5)];
        bar.fraction = total ? (double)done / total : 0;
        bar.tint = [state isEqualToString:@"working"] ? NSColor.systemBlueColor :
            [state isEqualToString:@"disconnected"] ? NSColor.secondaryLabelColor : NSColor.systemOrangeColor;
        bar.autoresizingMask = NSViewWidthSizable;
        [bar setAccessibilityElement:YES];
        [bar setAccessibilityRole:NSAccessibilityProgressIndicatorRole];
        [bar setAccessibilityLabel:name];
        [bar setAccessibilityValue:total ? @(100 * bar.fraction) : nil];
        [bar setAccessibilityMinValue:@0];
        [bar setAccessibilityMaxValue:@100];
        [row addSubview:bar];
    }
    NSMutableArray *lines = [NSMutableArray arrayWithObject:name];
    for (NSString *part in @[device[@"Case"] ?: @"", device[@"Step"] ?: @""]) {
        if (part.length) [lines addObject:part];
    }
    if (total && !installing) [lines addObject:[NSString stringWithFormat:@"已完成 %ld / %ld 步（%@）", (long)done, (long)total, percent]];
    NSString *action = device[@"Instruction"], *proof = device[@"Completion"];
    CGFloat y = 26;
    if (action.length) { [lines addObject:action]; y = HHWrappedText(row, action, y, NSColor.labelColor); }
    if (proof.length) {
        NSString *end = [@"完成条件　" stringByAppendingString:proof];
        [lines addObject:end];
        y = HHWrappedText(row, end, y, NSColor.secondaryLabelColor);
    }
    if (y > 26) [row setFrameSize:NSMakeSize(HHMenuWidth, y + 3)];
    *description = [lines componentsJoinedByString:@" · "];
    row.toolTip = *description;
    return row;
}

// A trailing tab stop keeps the actions as real NSMenuItems, with native
// hover, arrow-key navigation, Return and VoiceOver activation.
static void HHActionTitle(NSMenuItem *item, NSString *title, NSString *trailing) {
    item.title = title;
    NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
    style.tabStops = @[[[NSTextTab alloc] initWithTextAlignment:NSTextAlignmentRight location:HHMenuWidth-16 options:@{}]];
    NSMutableAttributedString *label = [[NSMutableAttributedString alloc] initWithString:title
        attributes:@{NSFontAttributeName:[NSFont menuFontOfSize:15], NSParagraphStyleAttributeName:style}];
    if (trailing.length) {
        [label appendAttributedString:[[NSAttributedString alloc] initWithString:[@"\t" stringByAppendingString:trailing]
            attributes:@{NSParagraphStyleAttributeName:style, NSFontAttributeName:[NSFont menuFontOfSize:14],
                         NSForegroundColorAttributeName:NSColor.secondaryLabelColor}]];
    }
    item.attributedTitle = label;
    [item setAccessibilityLabel:[trailing hasPrefix:@"v"] ? [NSString stringWithFormat:@"%@，当前版本 %@", title, trailing] : title];
}

@interface HHMenu : NSObject <NSMenuDelegate>
@property(nonatomic) BOOL pendingBinding;
@property(nonatomic,strong) NSStatusItem *item;
@property(nonatomic,strong) NSMenu *list;
@property(nonatomic,strong) NSMenuItem *summary, *notice, *open, *update;
@property(nonatomic,strong) NSMutableArray<NSMenuItem *> *devices;
@property(nonatomic,copy) NSArray<NSDictionary *> *lastDevices;
@property(nonatomic,copy) NSString *version;
@property(nonatomic,strong) NSURL *adminURL;
@property(nonatomic,strong) NSImage *logo;
@property(nonatomic,copy) NSString *iconMode;
- (void)showIcon:(NSString *)mode;
- (void)configureList;
- (void)display:(NSDictionary *)view;
@end
@implementation HHMenu
- (void)checkForUpdate:(id)sender { HHCheckForUpdate(); }
- (void)bindRunner:(id)sender { HHBindRunner(); }
- (void)menuWillOpen:(NSMenu *)list { HHRefreshPendingBinding(self.pendingBinding); }
- (void)openAdmin:(id)sender { if (self.adminURL) [NSWorkspace.sharedWorkspace openURL:self.adminURL]; }
- (void)showIcon:(NSString *)mode {
    if ([mode isEqualToString:self.iconMode]) return;
    self.iconMode = mode;
    self.item.button.image = HHStatusGlyph(self.logo, mode);
}
- (void)configureList {
    self.list = [[NSMenu alloc] initWithTitle:@"花火Harness"];
    self.list.autoenablesItems = NO;
    self.list.delegate = self;
    self.list.minimumWidth = HHMenuWidth;
    self.devices = [NSMutableArray array];
    self.summary = [self.list addItemWithTitle:@"正在连接后台" action:nil keyEquivalent:@""];
    self.summary.enabled = NO;
    self.summary.view = HHSummary(self.summary.title, @"", @"idle");
    self.notice = [self.list addItemWithTitle:@"" action:nil keyEquivalent:@""];
    self.notice.enabled = NO;
    self.notice.hidden = YES;
    [self.list addItem:[NSMenuItem separatorItem]];
    self.open = [self.list addItemWithTitle:@"" action:@selector(openAdmin:) keyEquivalent:@""];
    self.open.target = self; self.open.enabled = NO;
    HHActionTitle(self.open, @"打开网页版后台", @"↗");
    self.update = [self.list addItemWithTitle:@"" action:@selector(checkForUpdate:) keyEquivalent:@""];
    self.update.target = self; self.update.enabled = NO;
    NSString *version = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
    self.version = version.length ? [@"v" stringByAppendingString:version] : @"";
    HHActionTitle(self.update, @"检查更新…", self.version);
}

- (void)display:(NSDictionary *)view {
    NSString *mode = view[@"Mode"], *title = view[@"Title"];
    BOOL known = [view[@"Devices"] length] > 0;
    NSDictionary *ios = view[@"IPhone"], *android = view[@"Android"];
    NSInteger working = [ios[@"Working"] integerValue] + [android[@"Working"] integerValue];
    NSInteger connected = [ios[@"Connected"] integerValue] + [android[@"Connected"] integerValue];
    NSString *count = known ? [NSString stringWithFormat:@"已连接 %ld 台", (long)connected] : @"";
    NSString *headline = ![mode isEqualToString:@"human"] && known && working ?
        [NSString stringWithFormat:@"%ld 台运行中", (long)working] : title;
    [self showIcon:mode];
    self.summary.title = count.length ? [NSString stringWithFormat:@"%@，%@", headline, count] : headline;
    self.summary.view = HHSummary(headline, count, mode);
    NSMutableArray *tips = [NSMutableArray arrayWithObject:self.summary.title];
    if (title.length && ![headline isEqualToString:title]) [tips addObject:title];
    if (known) {
        [tips addObject:HHPlatformTip([view[@"IncludesIPad"] boolValue] ? @"iPhone / iPad" : @"iPhone", ios)];
        [tips addObject:HHPlatformTip(@"安卓", android)];
    }
    if ([view[@"Task"] length]) [tips addObject:view[@"Task"]];
    if ([view[@"Hint"] length]) [tips addObject:view[@"Hint"]];
    self.summary.toolTip = self.summary.view.toolTip = [tips componentsJoinedByString:@"\n"];
    self.item.button.toolTip = self.summary.toolTip;
    [self.item.button setAccessibilityLabel:[@"花火Harness · " stringByAppendingString:self.summary.title]];

    NSArray *rows = [view[@"Rows"] isKindOfClass:NSArray.class] ? view[@"Rows"] : @[];
    NSString *note = view[@"Notice"];
    if (!rows.count && !note.length) note = view[@"Hint"];
    if (![self.notice.title isEqualToString:note ?: @""]) {
        self.notice.title = note ?: @"";
        self.notice.hidden = !note.length;
        if (note.length) {
            HHMenuRow *block = HHRow(26);
            CGFloat end = HHWrappedText(block, note, 0, NSColor.secondaryLabelColor);
            [block setFrameSize:NSMakeSize(HHMenuWidth, end + 3)];
            self.notice.view = block;
        } else self.notice.view = nil;
    }
    while (self.devices.count > rows.count) {
        [self.list removeItem:self.devices.lastObject];
        [self.devices removeLastObject];
    }
    for (NSUInteger i = 0; i < rows.count; i++) {
        if (i < self.lastDevices.count && [rows[i] isEqual:self.lastDevices[i]]) continue;
        NSMenuItem *item;
        if (i < self.devices.count) item = self.devices[i];
        else {
            item = [[NSMenuItem alloc] initWithTitle:@"" action:nil keyEquivalent:@""];
            item.enabled = NO;
            [self.list insertItem:item atIndex:2 + i];
            [self.devices addObject:item];
        }
        NSString *description;
        item.view = HHDeviceView(rows[i], &description);
        item.title = item.toolTip = description;
    }
    self.lastDevices = rows;
}

@end
static HHMenu *menu;
static NSString *s(const char *text) { return text ? [NSString stringWithUTF8String:text] : @""; }

static void HHOnMain(dispatch_block_t work) {
    CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, work);
    CFRunLoopWakeUp(CFRunLoopGetMain());
}

void HHMenuInit(void) {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp finishLaunching];
    menu = [HHMenu new];
    menu.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
    NSStatusBarButton *button = menu.item.button;
    NSString *path = [NSBundle.mainBundle pathForResource:@"MenuTemplate" ofType:@"png"];
    NSImage *image = path ? [[NSImage alloc] initWithContentsOfFile:path] : nil;
    menu.logo = image ?: [NSImage imageWithSystemSymbolName:@"flame.fill" accessibilityDescription:nil];
    [menu showIcon:@"idle"];
    button.imagePosition = NSImageOnly;
    [button setAccessibilityLabel:@"花火Harness"];
    [menu configureList];
    menu.item.menu = menu.list;
    os_log(OS_LOG_DEFAULT, "Huahuo menu installed. status item visible=%{public}d, template=%{public}d", menu.item.visible, button.image.template);
}

void HHSetUpdateAction(const char *title, int enabled) {
    @autoreleasepool { NSString *label = s(title);
        HHOnMain(^{ HHActionTitle(menu.update, label, menu.version); menu.update.enabled = enabled != 0; });
    }
}
void HHMenuURL(const char *url, int pending) {
    @autoreleasepool { NSString *value = s(url);
        HHOnMain(^{
            menu.pendingBinding = pending;
            menu.adminURL = value.length ? [NSURL URLWithString:value] : nil;
            menu.open.action = @selector(openAdmin:);
            HHActionTitle(menu.open, pending ? @"重新打开绑定确认页" : @"打开网页版后台", @"↗");
            menu.open.enabled = menu.adminURL != nil;
        });
    }
}
void HHMenuBinding(int enabled) {
    HHOnMain(^{
        menu.pendingBinding = NO;
        menu.open.action = @selector(bindRunner:);
        HHActionTitle(menu.open, @"用团队账号绑定", @"↗");
        menu.open.enabled = enabled != 0;
    });
}
void HHMenuUpdate(const char *json) {
    @autoreleasepool {
        NSData *data = [s(json) dataUsingEncoding:NSUTF8StringEncoding];
        NSDictionary *view = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if ([view isKindOfClass:NSDictionary.class]) HHOnMain(^{ [menu display:view]; });
    }
}

void HHMenuRun(void) { [NSApp run]; }
void HHMenuStop(void) { HHOnMain(^{
    [menu.list cancelTracking];
    [NSApp stop:nil];
    [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0 context:nil subtype:0 data1:0 data2:0] atStart:NO];
}); }
