# 花火 Go Runner

Go Runner 是 Mac 真机、桌面客户端和 Linux Android 容器使用的执行器。Android 通过 USB 或无线 ADB，iPhone 通过有线或无线配对连接和 WDA。Mac 接入推荐使用数据线。云端 Mastra 负责任务、模型和报告。

## 当前覆盖

| 功能 | 支持范围 |
| --- | --- |
| Android | USB 调试、ADB 无线配对、设备发现、系统控件树、截图、点击和断言。已安装的花火可以直接执行。用例执行及等待人工期间延长息屏时间，结束后按设备授权恢复。 |
| 上传的 Android APK | Mac 安装包内置 AAPT2，运行时自动识别。已安装哈希匹配就跳过下载。首次安装前校验应用标识和 SHA-256，并持久化安装凭据。 |
| iOS | Mac 使用已初始化的完整 Xcode，发现已通过 USB 或 Wi-Fi 配对的 iPhone 并核对安装构建。Runner 可连接已运行的 WebDriverAgent，也可按设备配置启动手机上已有的团队签名 WDA。 |
| 恢复 | 本地记录设备通过准备的状态和每条用例的检查点。Runner 重启后会重新核对已准备设备。人工已在手机完成时，验证页面状态后继续。上一次点击或安装结果不明确时，保留待核对记录。 |
| 桌面 | 菜单栏、退出前保留 Runner、登录时启动、原生通知、无线配对引导、当前节点的 Admin 页面。 |
| Linux | 独立 Go 和 ADB 容器，保存设备配对密钥和运行检查点。适用于容器能访问的安卓设备。 |

Android OSS 构建支持由 Runner 下载并安装，也支持在手机上打开下载链接、由用户确认安装。两种方式都核对已安装版本及 APK SHA-256，使用私有配置允许的 HTTPS 源。Runner 安装模式显式指定清除数据时，只在批次首次执行前核对包名、版本、摘要和租约后清除一次。中断时保留单独的操作凭据。iOS TestFlight 任务核对版本号与构建号。手机确认的两种流程共用一个检查点。在打开链接前保存截止时间，重连后沿用原截止时间继续核对。

启用现有云端截图判断时，设置私有配置 `visionRecovery: true` 或环境变量 `HARNESS_VISION_RECOVERY=1`，云端也需要启用相同功能并配置模型。Runner 只在原步骤受阻时截取目标应用画面。模型可建议短暂等待或关闭已核对的临时弹窗，随后仍需按用例验证控件。

## macOS

构建工具为 Go、完整的 macOS 编译工具、与目标 CPU 兼容的 ADB。运行已打包的桌面程序时，Go 和 Node.js 无需单独安装。预览包包含 Go Runner、ADB 和 AAPT2。

在仓库根目录执行。设置 `ADB_BINARY` 为官方 Android Platform-Tools 的 adb，`BUILD_DIR` 为绝对输出目录。

```sh
mkdir -p "$BUILD_DIR"
(cd runner-go && CGO_ENABLED=1 MACOSX_DEPLOYMENT_TARGET=13.0 go build -trimpath -ldflags='-s -w -extldflags=-mmacosx-version-min=13.0' -o "$BUILD_DIR/runner-go" ./cmd/runner-go)
desktop/scripts/build-macos.sh "$BUILD_DIR" 0.1.0 "$BUILD_DIR/runner-go" "$ADB_BINARY"
```

初次接入团队时，从 Admin 的「Runner 接入与更新」复制提示词，到连接手机的 Mac 上运行。安装后执行 `HuahuoRunner connect --cloud https://harness.hzkeyouxiang.cn`，在浏览器核对这台 Mac 并用团队账号确认。再次接入或添加手机时复用原节点。连接手机后在 Admin 核对这台 Mac 名下的设备。

菜单栏意外退出后，正在执行或等待人工的任务由原 Runner 继续。重新打开同一用户的客户端即可接管原进程，查看状态或正常停止。要随账户登录自动启动，请在本机设置开启「登录时启动」。如 macOS 要求批准，点「打开系统登录项设置」，允许花火 Runner 后切回窗口核对状态。

Android 用数据线时开启「USB 调试」，在手机上确认 Mac 的授权请求。选择无线连接时，在手机「无线调试」页面显示配对地址和配对码后，打开菜单栏的配对功能。Runner 会记住已通过身份核对的无线设备，并在同一设备重新广播时尝试重连。已配对且有固定地址的设备也可以在私有配置中用 `androidWirelessPairs` 指定 `hardwareHash` 和 `endpoint`。

iOS 最低支持 15，保留手机系统。Mac 复用完整 Xcode 的签名工具；iOS 15/16 使用随包 go-ios v1.3.2 的 lockdown / XCTest 旧协议，iOS 17 及以上使用 CoreDevice（`xcrun --find devicectl`）。iOS 15 不要求开发者模式开关，iOS 16 及以上才按需开启。完成 iPhone 信任、配对，为目标 iPhone 准备签名有效的团队 WDA。使用无线连接时，在访达启用 Wi-Fi 显示。要让 Runner 自动启动手机上已安装的 WDA，在「本机设置与设备连接」为该设备填写实际的 `.xctrunner` Bundle ID。iOS 17 及以上已运行的 WDA 也可配置对应端点；iOS 15/16 由 Runner 按 UDID 绑定调试通道。USB 使用 usbmuxd，无线使用已配对的 Mac 与签名 WDA 的私有容器。无线测试所需的 WDA 构建步骤见 [旧系统接入说明](../docs/ios-legacy-support.md)。旧设备先准备匹配的开发者镜像，运行时不自动下载或改变系统。源码版用 `bash scripts/setup-ios-legacy-tool.sh` 按需准备工具，并按输出设置 `HARNESS_IOS_LEGACY_TOOL`。TestFlight 指定构建由 Runner 在任务中核对版本号和构建号。

macOS 执行器领取任务、运行和等待人工时都持有系统的空闲睡眠断言，显示器可自然熄屏。执行器退出时断言释放，重启时重新申请。纯 Go 的 Mac 构建及原生接口不可用时会调用系统自带的 `caffeinate`。合盖、系统强制睡眠、关机及网络中断会使节点离线。

Android 在线包的可信来源可在「本机设置 → Android 测试包下载来源」填写。无界面运行时使用 `androidOssAllowedOrigins`，例如 `["https://builds.example.com"]`。手机确认模式使用已随包分发的 ADB。选择由 Mac 执行器安装时，Runner 使用包内 AAPT2 核对下载的 APK。需要指定其他 AAPT2 时，可设置私有配置 `aapt2Path` 指向可执行文件的绝对路径。保存后重启 Runner。通过安装器分发的预览包暂未签名和公证。

### iPhone 在 XCTest 握手时退出 74

看到 `The test runner exited with code 74 before establishing connection` 时，记下失败时间和用例运行编号。用同一份已签名 WDA 重试一次无线只读检查。仍失败时，接上数据线，iOS 17 及以上确认 CoreDevice 的 `transportType` 为 `wired`，用同一份 WDA 跑通相同检查。拔线后确认变为 `localNetwork`，在后台再跑一次。可用 `xcrun devicectl device info details --device "$IPHONE_UDID" --quiet --timeout 8 --json-output -` 核对传输方式。

这条恢复路径已在 iPhone 11、iOS 18.3.1 上验证。若需要定位复发，保留失败和成功各一次的 Xcode 测试结果。根据同一轮的时间、会话 ID 和测试进程 PID，对照手机的 `testmanagerd`、WDA 测试进程和 Mac 的 `xcodebuild`。记录是否收到测试进程连接、何时开始交接 IDE 通道，以及 WDA 是否在 8100 端口就绪。若有线也失败，请一并提供有线那轮的原始错误。

## Linux Android 容器

在仓库根目录构建。x86 主机将 `linux/arm64` 改为 `linux/amd64`。

```sh
docker buildx build --platform linux/arm64 --load -t huahuo-harness-runner-go:local ./runner-go
docker volume create huahuo-go-runner-data
docker run --rm --name huahuo-go-runner --env-file /path/to/private-runner.env \
  --mount source=huahuo-go-runner-data,target=/data huahuo-harness-runner-go:local
```

私有环境文件应设置 `HARNESS_CLOUD_URL`、`HARNESS_NODE_ID`、`HARNESS_RUNNER_TOKEN`，应用标识按需设置 `HARNESS_ANDROID_APP_ID`。配对时在容器中使用 ADB，配对和连接分别使用手机显示的端口。

```sh
docker exec -it huahuo-go-runner adb pair PHONE_IP:PAIRING_PORT
docker exec huahuo-go-runner adb connect PHONE_IP:DEBUG_PORT
docker exec huahuo-go-runner runner-go devices
```

容器和测试机之间必须有可达的网络路由。使用 Tailscale 等子网路由时，可以指定手机的地址和调试端口连接。设备发现取决于网络是否透传 mDNS，配对仍遵循 Android 的授权流程。

### iOS 15/16 验证范围

iOS 15/16 的设备、应用清单和 XCTest 启动使用固定版本 go-ios；每次 WDA 请求均核对目标设备和当前传输。USB 经 usbmuxd 转发本机 HTTP，无线经 Apple 配对服务传递到绑定的 WDA。连接恢复时先核对前台 App 并读取可见窗口，随后恢复原运行断点。iOS 15 的协议和版本边界由自动测试覆盖，实机仍需单独验证。iOS 16.0 已在有线真机上读到花火 App 窗口。模拟器不可用或缺少旧系统真机时应报告验证缺口，不要求升级测试机。
