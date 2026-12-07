# iOS 15 最低版本与旧协议接入

2026-12-04：支持边界为 iOS 15 及以上。保留测试机原系统，不以工具、模拟器或缺少旧系统设备为由要求升级手机。

## 运行路径

iOS 15/16 使用固定版本 go-ios v1.3.2 的 lockdown、installation proxy 和旧 XCTest 协议。iOS 17 及以上保留 CoreDevice 路径。Xcode 继续负责现有签名与构建工具；更改 Harness 不会改变 Apple 对 Xcode 真机调试的兼容范围。

Runner 从已信任的 lockdown 会话读取 UDID、机型、系统和应用构建。未信任的显示信息只可上报 unauthorized。每次 WDA 请求均核对指定的设备和传输。USB 由 usbmuxd 转发到设备本机的 WDA。Wi-Fi 通过 Apple 配对服务打开所选签名 WDA 的私有容器，向该次启动的 WDA 传递请求。WDA 仅监听设备回环地址。身份冲突、请求的传输方式不存在、WDA Bundle ID 不匹配时拒绝继续。外部工具只继承最小环境，不能继承 Harness 凭据或隐式 GO_IOS 路由配置。

旧设备先按接入说明准备对应的开发者镜像和兼容的团队签名 WDA。日常任务不自动下载镜像、升级系统或重新签名。WDA 缺包才按所选设备安装；只改 IPHONEOS_DEPLOYMENT_TARGET 不保证嵌入的 XCTest 框架兼容旧系统。

锁屏状态在没有会话时可以未知，活动 WDA 会话与周期核对负责补充。iOS 15 没有开发者模式开关；iOS 16 及以上按需开启。旧系统的 TestFlight 链接自动打开不作保证，保留人工确认和安装版本核对。

## 准备支持无线恢复的团队 WDA

用团队已有的 Appium WebDriverAgent 源码和常规开发签名构建测试助手。先在 Harness 仓库运行以下命令，第二个路径指向尚未创建的目录。

```sh
node scripts/prepare-paired-wda.mjs /path/to/WebDriverAgent /path/to/prepared-WebDriverAgent
```

打开新目录中的 `WebDriverAgent.xcodeproj`，沿用团队签名，构建包含目标 iOS 版本的 `WebDriverAgentRunner`。按既有安装流程校验真机授权和签名，把签好的助手安装到目标设备，在 Runner 设置中填写该助手的实际 `.xctrunner` Bundle ID。普通 WDA 可以继续走 USB；首次启用上述无线恢复路径需要使用包含配对通道的构建。业务 App 无需重新安装。

团队 Mac Runner 0.1.83 预览包内附签名助手 build 2。安装 Mac Runner 后，在访达对应用选择「显示包内容」，解压 `Contents/Resources/HarnessPairedWDA.zip`。在安装到手机前，用 `scripts/check-ios-wda-signing.py --app <助手路径> --udid <设备 UDID> --team <Team ID>` 核对描述文件。描述文件未覆盖该设备时，由构建维护人从同版源码按团队流程签名。已有旧版无线助手仍可读窗，要使用按钮内部定位，请更新到含该能力的助手。

恢复时，后台首先显示设备已连接、等待目标 App 窗口。Runner 确认当前连接能读到原目标 App 的可见窗口后，才允许同一运行从断点继续。窗口未读到时保留当前步骤，最长等待五分钟；已有的人工操作期限更早时，以较早的期限为准。

## CoreDevice IPv6 监听地址

团队 WDA 准备脚本同时修正随 WDA 源码附带的 CocoaAsyncSocket 接口解析器。旧解析器会把 `fdxx:…::1` 按冒号拆成接口名和端口，导致 iOS 17 及以上的 CoreDevice 路径报 `Unknown interface`。准备后的源码先识别并规范化完整 IPv6 字面量，IPv4、接口名称及其可选端口仍沿用原规则；格式错误的多冒号地址按未知接口拒绝，不退回全接口监听。

此修复需要从准备后的源码重新构建、按原团队流程签名并更新助手。递增助手 `CFBundleVersion`，在原 UDID 的 `iosManagedWDA.signedAppPath` 保存新包，Runner 才能按构建版本复用或补装。Mac 绑定、设备登记和业务 App 沿用原配置。

## 依据

- [Apple Xcode 兼容表](https://developer.apple.com/xcode/system-requirements/)：当前 Xcode 27.2 的真机调试从 iOS 17 起。
- [go-ios v1.3.2 XCTest 分派](https://github.com/danielpaulus/go-ios/blob/v1.3.2/ios/testmanagerd/xcuitestrunner.go)：iOS 17 之前走旧协议。
- [已信任的 lockdown 查询](https://github.com/danielpaulus/go-ios/blob/v1.3.2/cmd_device_diagnostics.go)：lockdown get 使用 ConnectLockdownWithSession。
- [官方固定版本发布](https://github.com/danielpaulus/go-ios/releases/tag/v1.3.2)：Mac 通用二进制和 LICENSE 由准备脚本校验固定 SHA-256；随包分发 MIT 许可证。

## 验证

自动测试覆盖 iOS 15/16 版本边界、未信任状态、清单身份冲突、多手机同端口、指定 USB/无线传输、WDA Bundle ID、应用版本、输出限制、环境凭据隔离和启动超时/取消清理。

2026-12-04 10:44（Asia/Shanghai），修改后的生产代码在“叉艾斯”（iPhone11,6，iOS 16.0）上经 USB 启动已有签名 WDA，确认花火 App（com.hangzhouchuda.huahuoai，0.1.0 / 202612032131）位于前台，读到一个可见 XCUIElementTypeWindow，读后再次核对仍为 wired。

2026-12-04 下午，同一台 iOS 16.0 设备上的连续读窗任务实际完成 48 步。前 10 步通过 USB，拔线后仅保留 Wi-Fi。原运行在第 11 步保留断点，约 68 秒后读到目标 App 的可见窗口并续跑。第 14、41 步的会话中断也分别恢复，48 条步骤完成回执顺序一致且没有重复。

没有 iOS 15 真机，iOS 15 只完成协议夹具和边界测试；尚不能宣称 iOS 15 真机通过。没有为本次验证启动模拟器或改变手机系统。本机读窗成功和团队后台可用状态是两项独立验收，后台需在运行新版 Runner 后按 Mac 名称核对。

2026-12-07 19:07（Asia/Shanghai），修复后的团队 WDA build 3 在 iPhone 11 / iOS 18.3.1 上经 USB 完成后台原生批次：目标为已安装的 TestFlight 版无限花火 `com.keyouxiang.huahuoai`（0.1.0 / 202612041845），唯一断言 `assertVisible` / `class name` / `XCUIElementTypeWindow` 通过，用例执行约 8.3 秒，无点击、输入或人工步骤。读后再次核对同一设备仍通过 USB 连接。此次没有验证其他系统版本的真机或 Wi-Fi 读窗。
