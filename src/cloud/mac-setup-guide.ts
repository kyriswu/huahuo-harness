import signingTeam from '../shared/ios-signing-team.json' with { type: 'json' };
import { defaultAppIds } from '../shared/protocol.js';

export const xctest74Help = {
  setting: '请确认这台 iPhone「设置 → 开发者」里的「启用 UI 自动化」已开启。',
  authorization: '重试时若出现 XCTest 或 UI 自动化授权，请在这台 iPhone 上按提示输入锁屏密码并确认。没有弹窗时，直接查看检查结果。',
  restart: '如果开关已开启，重试仍报 74，请用数据线直连这台 Mac，保持接线和开关开启，重启 iPhone 一次。开机后先用锁屏密码解锁，打开待测 App，再重试。',
  contact: '如果有线重启后仍报 74，请把设备名、本次检查时间和报错交给这台 Mac 的维护人。有诊断编号时一并附上。',
  proof: 'Runner 实际读到这台 iPhone 上的待测 App 窗口后，才算恢复成功。',
};

const iosSigningTeam = `${signingTeam.name}（Team ID ${signingTeam.id}）`;
export const firstIphoneSigning = `iPhone 测试助手使用 ${iosSigningTeam} 的开发签名。按这台手机的 UDID 复用已有登记和有效签名；仅在 Apple 设备清单确认未登记时，说明年度名额并取得本次确认，再只登记这台手机。描述文件缺少设备时先查设备清单。`;

export const macSetupGuide = `# 在 Mac 上接入花火测试手机

供同事粘贴提示词后，由本机 Codex 执行。先检查这台 Mac 的 Runner 和已连上的手机。推荐用数据线接入，也可复用已有无线连接。如果已绑定团队后台，直接接入新手机。能从设备清单认出机型和系统就继续；目标不明确时，只问要接哪一台。只配置所选平台。

## 第一次用这台 Mac

同一台 Mac 的 Android 和 iPhone 共用一个 Go Runner。网页负责下发任务和查看报告。菜单栏花火图标显示工作进度，感叹号表示需要处理。

在[团队后台](https://harness.hzkeyouxiang.cn/admin)登录，打开「Runner 接入与更新 → 下载或更新 Mac Runner」，按 Apple 芯片或 Intel 下载 .pkg，双击安装到当前用户。如果团队内部版提示无法验证开发者，核对来源和版本后，按下载区「Mac 提示无法验证开发者？」的说明操作。公司管理的 Mac 没有放行选项时，联系维护人。

访达中应用显示为「花火Harness」。本机命令位于 "$HOME/Applications/花火 Runner.app/Contents/MacOS/HuahuoRunner"，配对工具位于同一应用的 Contents/Resources/bin 目录。以后登录 Mac 会自动运行。如果 macOS 禁用了登录项，请在「系统设置 → 通用 → 登录项与扩展」允许后台活动。

首次绑定时，打开「花火Harness」，或由 Codex 执行下面的命令。两种方式选一种即可。浏览器打开后，用有 Harness 访问权限的团队账号登录，核对 Mac 名称并点「确认绑定」。已经登录的同事可直接确认。Runner 会保存绑定并自动上线。以后添加手机时直接复用原配置。

~~~sh
"$HOME/Applications/花火 Runner.app/Contents/MacOS/HuahuoRunner" connect --cloud https://harness.hzkeyouxiang.cn
~~~

误关网页时，点花火菜单中的「重新打开绑定确认页」，可拿菜单里的核对码与网页对照。如果菜单提示原绑定已失效，点「用团队账号绑定」，在网页重新确认。同一台 Mac 可用同一条命令重新接入。第二台 Mac 在自己的浏览器确认，会取得独立节点。旧版 Runner 不认识 connect 命令时，先从团队后台更新 Runner。

## 接 Android

- 用数据线把手机接到 Mac，在手机的开发者选项中开启「USB 调试」。若手机弹出授权请求，确认是这台 Mac 后点「允许」。使用安装包中的 Contents/Resources/bin/adb 执行 devices -l，在后台按 Mac 名称核对机型。
- 选择无线连接时，让手机和 Mac 连上同一个可互通的 Wi-Fi。已配对的手机直接重连。Android 11 及以上的新手机打开「设置 → 开发者选项 → 无线调试 → 使用配对码配对设备」。用随包 adb pair <配对 IP:端口>，在本机输入配对码。全程可用 Wi-Fi。
- 配对成功后先等自动连接。仍未出现时，用无线调试**主页面**当前显示的地址和端口执行 adb connect <调试 IP:端口>，用 adb devices -l 和后台的机型交叉核对。屏幕上的配对端口只用于配对。

- 普通测试直接使用系统控件树。若测试包含 Android XPath 或复杂 UiSelector，先核对目标手机上的 io.appium.uiautomator2.server 和 io.appium.uiautomator2.server.test。通过该手机的 ADB transport_id 运行 pm list instrumentation，已有对应 AndroidJUnitRunner 就直接使用。缺包时，安装包在「花火 Runner.app/Contents/Resources/uiautomator2」随附 server.apk 和 server-test.apk。用同一 transport_id 逐个确认 pm path，只对缺少的包执行 adb -t <transport_id> install <APK 路径>。完成后重新核对 instrumentation。手机要求确认时再提醒；安装被拒绝就报告具体原因。

## 接 iPhone

最低支持 iOS 15。保留测试机当前系统，不得因 Xcode、devicectl 或模拟器不支持而要求升级手机。没有 iOS 15 真机时，用协议夹具覆盖并明确尚未实机验证；模拟器不可用不影响已连接真机的验证。iOS 15/16 走随包 go-ios v1.3.2 的 lockdown / XCTest 旧协议；iOS 17 及以上沿用 CoreDevice。两条路径共用原 Mac 绑定和手机 UDID，不能把旧系统的 unsupported 当作未信任或反复要求重新配对。

旧协议工具位于「花火 Runner.app/Contents/Resources/bin/ios」。源码版仅在所选手机需要时运行 bash scripts/setup-ios-legacy-tool.sh，并按输出设置 HARNESS_IOS_LEGACY_TOOL。工具来自固定版本的官方发布并校验 SHA-256。日常运行不自动下载开发者镜像或改变系统。

- 在首次接 iPhone 的 Mac 上核对完整 Xcode：运行 xcodebuild -version 和 xcodebuild -checkFirstLaunchStatus；仅 iOS 17 及以上要求 xcrun --find devicectl。若缺少，使用团队现有渠道或 Mac App Store 安装兼容版本，打开并完成首次初始化。在 Xcode 的 Settings → Locations 选择该版本的 Command Line Tools。已有正常配置的 Mac 直接复用。
- 首次接入建议用数据线。解锁 iPhone，若手机弹出「信任此电脑」，请确认这台 Mac。iOS 16 及以上按系统提示启用「设置 → 隐私与安全性 → 开发者模式」；iOS 15 没有该开关，不要求查找。iOS 17 及以上用 xcrun devicectl list devices 和 device info details 核对；iOS 15/16 用随包 ios list，再执行 ios lockdown get --udid=<UDID> 核对已信任的会话、机型和系统，用系统 usbmuxd 清单核对该 UDID 的 USB 连接。同一台 Mac 接多台 iPhone 时，后续命令均使用这台手机的 UDID。
- iOS 15/16 首次调试需挂载与手机系统对应的 Apple 开发者镜像。先复用本机已有镜像；缺少时仅为这台手机执行随包 ios image auto --udid=<UDID> --basedir=<本机镜像目录>，或 ios image mount --udid=<UDID> --path=<已有镜像路径>。挂载调试镜像不升级手机系统。
- 选择无线连接时，让两台设备连上同一个可互通的 Wi-Fi。已通过 Wi-Fi 配对的 iPhone 可直接接入。首次启用无线连接时，在访达该 iPhone 的「通用」勾选「连接到 Wi-Fi 时显示此 iPhone」并点「应用」，拔线后确认设备仍然在线。
- 一部手机若接过多台 Runner，本机能发现它而后台仍显示离线时，查看设备的「无线连接」。若页面列出多个可选 Mac，选本次使用的 Mac，等它下一次上报，再核对设备和读窗。已有选择请求时先等该请求的结果。
- 核对手机上已安装团队签名的 WebDriverAgent（WDA，iPhone 测试助手）和要测的 App。iOS 17 及以上用 xcrun devicectl device info apps --device <UDID> --bundle-id <BUNDLE_ID> 查询；iOS 15/16 用随包 ios apps --all --udid=<UDID>，仅核对目标 Bundle ID 的实际安装版本。待测 App 缺失时，沿用团队提供的构建或已有 TestFlight 链接。
- iOS 15/16 通过 USB 可复用普通团队 WDA。需要拔线切 Wi-Fi 续跑时，请先向团队构建维护人领取支持配对通道、开发描述文件覆盖这台 iPhone 的签名 WDA。维护人可在 Harness 源码仓库使用 scripts/prepare-paired-wda.mjs 准备助手，再按团队流程构建和签名。安装后，在 Mac 的 Runner 设置中为这台手机选择新助手实际的 .xctrunner Bundle ID。[团队 WDA 构建说明](https://github.com/kyriswu/huahuo-harness/blob/main/docs/ios-legacy-support.md)
- 首次接入或已有助手需要更换时，按下方「核对团队与设备登记」处理。测试客优享的「无限花火」时，目标 App 的 Bundle ID 为 ${defaultAppIds.ios}。在已绑定的 Mac 上核对 Runner 设置中的 iOS 测试应用；团队迁移时，在任务空闲后将原业务包名更新为该值。其他 App 按用例指定的 Bundle ID 核对。同名 App 可并存，读窗时核对前台 Bundle ID。测试助手单独签名和安装。
- WDA 和待测 App 的 MinimumOSVersion 必须不高于手机系统；需要覆盖 iOS 15 时，WDA 构建设置 IPHONEOS_DEPLOYMENT_TARGET=15.0，并核对嵌入的 XCTest 框架也兼容目标系统，保留最低系统的 API 可用性检查。优先复用团队已有的兼容签名构建，单改部署版本不代表运行时兼容。iOS 17 及以上用 xcrun devicectl device install app --device <UDID> <本机的WDA.app路径>，iOS 15/16 用随包 ios install --udid=<UDID> --path=<本机的WDA.app路径> 安装签过名的构建，并查回实际安装的 .xctrunner 标识。在本机私有配置的 iosManagedWDA 对象中，以这台手机的 UDID 为键保存 bundleId。如果这份签名 .app 会留在 Mac 上，同时将绝对路径写入 signedAppPath，供缺包时自动补装。用权限 0600 的临时文件在同一目录原子替换，保留其他手机和节点字段。Runner 在任务空闲后重新读取配置。
- 发起一次读取目标 App 窗口的检查。如果弹出 XCTest 或 UI 自动化授权，在手机上确认并按系统提示输入锁屏密码。处理完后核对原检查，必要时再发起一次读窗。连接拒绝先核对 WDA 是否安装、是否绑定到这台手机。iOS 15/16 由 Runner 用随包工具启动 XCTest，并核对目标 UDID。USB 经 usbmuxd 读窗，Wi-Fi 通过已配对 Mac 和签名 WDA 的私有容器读窗。验收无线连接时，拔线后确认 Runner 实际读到目标 App 的可见窗口。

### 核对团队与设备登记

${firstIphoneSigning}

1. 用数据线识别目标 iPhone 后记下机型和完整 UDID。若同时列出 USB 与 Wi-Fi，以同一个 UDID 认作一台。若有多部候选且无法确认刚插的是哪部，先请同事选一部。
2. 先查本机为该 UDID 保存的 WDA 和手机实际安装的助手。核对实际签名团队和助手标识，能通过所选连接读到目标 App 可见窗口时直接复用。签名信息缺失或与指定团队不符时，按下面两步核验并准备对应的助手。新 Mac 与手机之间若需要信任，按手机提示操作。已经登记过的手机换 Mac 仍沿用原登记。
3. 需要签名或安装时，在 Apple Developer 的 Membership 或 Certificates, Identifiers & Profiles 页核对上述 Team ID。在 Devices 按完整 UDID 查询。已启用则复用登记；处于处理中时保留进度，等 Apple 显示可用于签名再继续。已停用或无权查看时报告 Apple 显示的状态和所需操作。确认查无该 UDID 时，向同事说明机型、UDID 末位、团队及“占用本会员年度 1 个 iPhone 测试设备名额，年内停用也不返还”，等明确同意后只提交一次。提交结果不明确时先按 UDID 回查。
4. 取得覆盖此 UDID 的开发描述文件，再签名或复用团队构建。用 codesign --verify --deep --strict 核验 .app；用 codesign -dv --verbose=4 核对 TeamIdentifier 和助手标识。用 security cms -D -i 解码 .app 内的 embedded.mobileprovision，在本机核对 TeamIdentifier、ExpirationDate、ProvisionedDevices 和 Entitlements 中的 application-identifier 是否覆盖该助手。已登记但描述文件缺少 UDID 时，更新描述文件并重新签名即可。旧系统的无线测试需使用上面支持配对通道的助手。
5. 按上文针对实际 iOS 版本安装，回读该 UDID 上的助手标识并保存到 Runner。首次有线接入用 USB 读到指定 App 的可见窗口，并在后台按 Mac 名称核对同一设备。需要无线续跑时，再在拔线后单独验收 Wi-Fi 读窗。已经无线配对并选择无线接入时，可直接验收 Wi-Fi。报告里写出实测通过的连接方式。下次插线或无线重连从已有绑定、签名和配置开始，出现失效时只补对应的一项。

[Apple 测试设备登记与年度名额](https://developer.apple.com/help/account/devices/devices-overview/)

安装包带有签名检查器时，Codex 可直接用它完成第 4 步的本机核对。将下面的占位值换成本机实际的 WDA 路径和选中手机的完整 UDID。旧安装包按第 4 步用 macOS 自带工具核对即可。

~~~sh
/usr/bin/python3 "$HOME/Applications/花火 Runner.app/Contents/Resources/bin/check-ios-wda-signing.py" --app "<签名助手.app 的绝对路径>" --udid "<所选 iPhone 的 UDID>" --team ${signingTeam.id}
~~~

### XCTest 测试连接未建立（74）

1. ${xctest74Help.setting} 回到待测 App，在后台该设备旁重试一次。
2. ${xctest74Help.authorization}
3. ${xctest74Help.restart}
4. ${xctest74Help.contact}

${xctest74Help.proof} 如果刚完成的是设备准备，请查看排队用例的读窗结果。没有排队用例时，按下方的只读检查验证。

## 何时算接好了

在已登录的团队后台按 Mac 名称找到目标手机，核对机型和连接状态。若提示锁屏，请先解锁，等待状态更新。若页面提供检查按钮，请按设备旁提示操作。Android 以后台「可用」为准。首次接入 iPhone 要在「发起测试」选择这台已连接的设备和已装版本，用一条只读断言核对目标 App 窗口（class name 为 XCUIElementTypeWindow），以实际报告为准。手机端需要确认时，一次只告诉同事当前该点哪里、点完会出现什么。同事处理后刷新核对。仍受阻时说明卡在哪一步以及下一项操作。

完成时给出 Mac、手机、实际连接方式和后台状态。首次接入 iPhone 时附上读窗结果或未完成的具体阶段。仅核实本机设备时，报告「已识别，后台待核对」。
`;
