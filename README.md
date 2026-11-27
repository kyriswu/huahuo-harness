# 花火 Harness

独立 Admin 管理设备、用例批次和报告。专用 Mac 用 Appium 操作测试机，领取的步骤和恢复规则都有版本。一个批次绑定一台设备，按清单顺序执行。每个用例有结果后，更新同一份 Markdown。

## 用 Docker 开发

首次运行时执行 `npm run setup` 生成本机私有的 `.env`，然后启动云端服务。

```sh
docker compose up --build -d
```

打开 `http://127.0.0.1:4111/admin`，使用 `.env` 里的操作端令牌登录。如果本机端口已占用，可用 `HARNESS_HOST_PORT=4112 docker compose up --build -d`，并把 Mac 执行器的 `HARNESS_CLOUD_URL` 指向新端口。

Compose 使用命名卷保存 `/data/cloud.sqlite`、`/data/chat.sqlite` 和 `/data/reports`。重建容器会继续使用同一个卷。应用进程以 UID 1000 运行，`/healthz` 验证凭证配置、SQLite 初始化和报告目录写权限。

连接真机时，按设备平台准备 Mac 并将执行器指向容器端口。

## 云端和 Mac 各准备什么

用例、调度、模型和报告都在云端。只在 Admin 下发任务的同事用浏览器即可。连接真机的 Mac 跑 Node.js、Appium 和 Runner，在私有 `.env` 中填入云端地址 `HARNESS_CLOUD_URL`、执行器令牌 `HARNESS_RUNNER_TOKEN` 和节点 ID `HARNESS_NODE_ID`。

| 要测试的设备 | Mac 上安装的设备工具 | 手机或签名准备 |
| --- | --- | --- |
| Android | JDK、Android Platform-Tools（ADB）、Android Build Tools | 开发者选项与无线调试，或 USB 调试 |
| iPhone | 与目标 iOS 兼容的完整 Xcode，项目锁定的 XCUITest 驱动 | 配对并信任 Mac、开发者模式、团队 WebDriverAgent 签名 |

只选择当前要测的平台。iPhone 流程不依赖 JDK、ADB 或 Android SDK。项目锁定的 Appium npm 依赖可由两个准备脚本复用。

## 新 Mac 接入安卓真机

这条路径适用于 Android 11 或更新版本的无线调试。先把 Mac 和手机连到同一个可互通的 Wi-Fi，并在手机上安装本轮要测的花火 APK。

### 1. 准备 Mac

在 Harness 仓库根目录执行下面两行，也可以让有本机终端权限的 AI 执行。脚本复用合适的 Node.js、JDK 和 Android SDK，自动补齐缺少的工具和项目锁定的 Appium 依赖。系统权限或 Android SDK 许可出现时，在本机确认。

```sh
bash scripts/setup-mac-android.sh
source .harness/mac-android.env
```

如果 macOS 提示要访问局域网，在「系统设置 → 隐私与安全性 → 本地网络」允许实际运行 ADB 的终端或 AI 应用。 [Apple 本地网络权限](https://support.apple.com/zh-cn/guide/mac-help/mchla4f49138/mac)

### 2. 打开手机无线调试并配对

在「关于手机」里通常可连续点击「版本号」七次开启开发者选项。进「开发者选项」开启「无线调试」，选择「使用配对码配对设备」。不同品牌菜单名称会有差异，可以把品牌、型号和 Android 版本发给 AI 查。

- 用配对弹窗里的 IP 与端口执行 `adb pair IP:配对端口`，在终端提示处输入手机显示的六位码。
- 配对后运行 `adb devices -l`。如果设备没有自动出现，用「无线调试」主页面显示的 IP 与端口执行 `adb connect IP:连接端口`，再查一次。配对端口和连接端口通常不同，设备状态应显示 `device`。
- 切换 Wi-Fi 或重新打开无线调试后，先看手机上的新地址。连接超时时，检查两台设备的网络是否互通以及 Mac 的局域网权限。 [Android 无线调试](https://developer.android.com/tools/adb#wireless-android11-command-line) · [开发者选项](https://developer.android.com/studio/debug/dev-options)

### 3. 启动执行器并跑一条用例

连接团队 Admin 时，在 Mac 私有的 `.env` 配置团队提供的 `HARNESS_CLOUD_URL`、`HARNESS_NODE_ID` 和 `HARNESS_RUNNER_TOKEN`。节点 ID 和令牌须与云端配置匹配。换机时，先停止旧 Mac 上使用同一节点 ID 的执行器。测试包的包名或启动 Activity 变化时，通过实机安装包核对 `HARNESS_ANDROID_APP_ID` 和 `HARNESS_ANDROID_ACTIVITY`。

分别开启两个终端，在 Harness 仓库根目录执行。每个新终端先加载工具路径。

```sh
source .harness/mac-android.env
npm run appium
```

```sh
source .harness/mac-android.env
npm run runner
```

在 Admin 的「设备」页找到这台真机，点「准备设备」。首次准备可能安装 Appium 辅助 APK，如手机弹出安装提示，请确认。显示「可用」后，让手机停在花火的验证码登录页。在「测试对话」选中该设备，发送下面的只读检查，并在对话或批次报告里看实际结果。

> 断言可见 accessibility id=验证码登录

### 可以直接问 AI

> 请帮我在这台 Mac 上接入花火 Harness 安卓真机。Mac 的芯片和 macOS 版本是【填写】，手机品牌、型号和 Android 版本是【填写】。请在当前 Harness 仓库先运行 `bash scripts/setup-mac-android.sh`，补齐缺少的基础工具。按我的手机型号告诉我怎么开开发者选项和无线调试，区分配对端口和连接端口。需要管理员权限、SDK 许可或手机确认时告诉我。连上后启动 Appium 和执行器，确认 Admin 里设备可用，跑一条只读登录页检查并看报告。

## 新 Mac 接入 iPhone

### 1. 准备 Xcode 和执行器

使用支持目标 iOS 版本的完整 Xcode。首次打开时按 Xcode 提示完成初始化。在 Harness 仓库根目录运行下面的命令，也可以让有本机终端权限的 AI 运行。准备脚本检查 Xcode 和 `devicectl`，补齐缺少的 Node.js、npm 和项目 Appium 依赖。版本兼容性以目标设备能在 Xcode 中使用为准。

```sh
bash scripts/setup-mac-ios.sh
source .harness/mac-ios.env
xcrun devicectl list devices
```

### 2. 配对并打开开发者模式

首次可以用 USB 线连接 iPhone，在手机上解锁并确认「信任此电脑」。打开 Xcode 的设备管理页面确认配对。支持无线首次配对的 Xcode 与 iOS 组合也可从 Device Hub 的「配对附近设备」按提示操作。配对后使用无线时，让两台设备在同一可互通的 Wi-Fi，并确认拔线后 `xcrun devicectl list devices` 仍可看到手机。无线不可用时可继续用 USB。 [Apple 设备配对说明](https://developer.apple.com/documentation/xcode/managing-your-simulated-and-physical-devices-in-device-hub)

在 iPhone 的「设置 → 隐私与安全性 → 开发者模式」开启并按提示重启、确认。如果找不到该选项，先启动 Xcode 配对。若设备显示「开发者 → 启用 UI 自动化」，按测试需要开启。Mac 提示局域网访问时，允许实际使用的终端、Xcode 或 AI 应用。 [Apple 开发者模式](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device) · [XCUITest 真机准备](https://appium.github.io/appium-xcuitest-driver/latest/getting-started/device-setup/#real-devices)

### 3. 准备签名并试跑

在 iPhone 上安装本轮测试的花火构建。Mac 使用团队已有的 WebDriverAgent 签名。在私有 `.env` 配置云端地址、节点 ID 和执行器令牌。设置 `HARNESS_IOS_APP_ID` 为实际测试包的 Bundle ID，并与云端一致。团队提供单独的 WDA 签名配置时，`HARNESS_WDA_XCCONFIG` 指向本机签名文件，`HARNESS_WDA_BUNDLE_ID` 填团队指定的 WDA 标识。证书与密钥由团队在 Mac 上按既有流程准备。 [XCUITest 签名配置](https://appium.github.io/appium-xcuitest-driver/latest/reference/capabilities/#webdriveragent)

在两个终端分别加载 `source .harness/mac-ios.env`，然后各自运行 `npm run appium` 和 `npm run runner`。在 Admin 选中 iPhone 并点「准备设备」。首次准备可能构建并安装 WDA。设备可用后，选中该 iPhone，用实际登录页的可见标题跑一条只读检查，例如 `检查「验证码登录」可见`，再查看批次报告。

### 可以直接问 AI

> 请帮我在这台 Mac 上接入花火 Harness 的 iPhone 真机。Mac 芯片和 macOS 是【填写】，Xcode 版本是【填写】，iPhone 型号和 iOS 版本是【填写】。请在当前 Harness 仓库运行 `bash scripts/setup-mac-ios.sh` 补齐共用工具。按我的版本告诉我如何用 Xcode 配对、开启开发者模式和确认无线可用。复用团队已有的签名配置，需要我在 Mac 或手机确认时告诉我。启动 Appium 和执行器后，帮我在 Admin 准备设备，跑一条只读登录页检查并看报告。

## 在 Mac 上直接运行

使用 Node.js 24.15 或更新版本，以及 npm 10 或更新版本。开发时可以用 `npm run setup` 创建本机 `.env`，再加载所选平台生成的环境文件并运行 `npm run local` 一次启动 Admin、Appium 和执行器。生产或团队 Admin 使用上节分开启动的方式。

`.env` 可用 `HARNESS_DEVICE_IDS` 限定允许执行的测试机。Android 模拟器须指定 `HARNESS_ANDROID_EMULATOR_ID`。Appium 固定监听 `127.0.0.1`。测试 iPhone 的配对和签名流程见上一节。

后台扫描只读取设备清单。准备 Android 前会核对花火测试包是否已安装。准备失败后会保留原因，可以在 Admin 点「重试准备」。

## 用例和报告

「测试对话」支持直接描述要验证的页面、按钮和结果，也可以仅上传测试清单。支持文本、Markdown、CSV、JSON、YAML、Word、Excel、含文本的 PDF，以及 PNG、JPEG、WebP。每次最多 4 个附件，单个 3 MB，总计 8 MB。支持的内容会被解析，无法读取的附件会显示原因。

配置 `OPENAI_API_KEY` 和 `HARNESS_PLANNER_MODEL=openai/gpt-5.4-mini` 后，复杂需求和图片可由模型整理。已知且明确的测试会自动下发给被选中的可用设备。对话显示进度、逐条结果和可下载报告。未映射的条目随批次记录。可在「进阶手动下发」配置结构化用例。

在云端和 Mac 执行器同时设置 `HARNESS_VISION_RECOVERY=1`，可在规则无法处理的界面中断时请求截图辅助，使用 `HARNESS_VISION_MODEL` 或规划模型。截图辅助每个步骤最多请求一次。执行器可以等待遮挡消失，或核对后关闭明确的无关弹窗，然后重新验证原断言。若仍失败，原因归入当前用例。只有操作结果无法确认时才暂停整个设备上的批次。截图仅用于这次辅助判断，报告截图另由 `HARNESS_ALLOW_SCREENSHOTS` 控制。

Admin 支持 Markdown 标题、编号列表、普通段落和结构化 JSON。整理时会保留原文。已知的元素定位可直接用 `点击 accessibility id=元素标识`、`断言可见 id=元素标识` 或 `断言文本 id=元素标识 => 预期内容` 表达。较复杂的非统一清单可在已有模型权限下配置 `HARNESS_PLANNER_MODEL`，并提供经过确认的元素定位。无法可靠映射的用例标记为「未映射」，仍进入最终报告。

常规失败会写进报告后继续跑下一条。已配置的权限弹窗按当前用例选择指定按钮。通知遮挡会在有限等待后重新定位，切出花火则尝试拉回前台并检查页面。操作结果不明时批次暂停，核对业务状态后在 Admin 点「确认恢复」。它从下一条继续，保留本条的待核对结果。

报告可在 Admin 打开或下载。同一批次始终写入同一份 Markdown。直接在 Mac 上运行时默认写入 `.harness/reports/<batchId>.md`，容器内写入 `/data/reports/<batchId>.md`。SQLite 里的运行记录和报告可分别保存。截图上传默认关闭，需要时在云端和执行器分别设置 `HARNESS_ALLOW_SCREENSHOTS=1`。

## 发布到 Kubernetes

使用仓库根目录的 `Dockerfile` 构建和发布镜像，镜像架构应包含集群节点的平台。把 [Kubernetes 清单](deploy/kubernetes/harness.yaml) 的 `image` 改为已发布的版本或摘要。清单启动一个 Pod，使用集群默认的 StorageClass 申请 1 GiB 持久卷，并提供 ClusterIP 服务。

单 Pod 独占 SQLite 数据目录，发布时采用 `Recreate`。选择支持文件锁的块存储类，存储驱动应支持 `fsGroup: 1000`。备份时将 SQLite 数据和报告目录一起纳入现有的持久卷备份流程。

把 `HARNESS_NAMESPACE` 设置为目标命名空间，并在该命名空间提供名为 `huahuo-harness-env` 的 Secret，包含两个独立的 32 字符以上凭证 `HARNESS_OPERATOR_TOKEN` 和 `HARNESS_RUNNER_TOKEN`。可按需配置 `HARNESS_NODE_ID`、测试 App ID 以及现有的 OpenAI 模型变量。

```sh
kubectl -n "$HARNESS_NAMESPACE" apply -f deploy/kubernetes/harness.yaml
kubectl -n "$HARNESS_NAMESPACE" rollout status deployment/huahuo-harness
```

给 Mac 执行器配置集群现有的 HTTPS 入口，转发 `/admin` 和 `/api/harness/v1/` 到服务端口 4111，并允许至少 12 MiB 的 HTTP 请求体以支持附件上传。Mac 的 `HARNESS_CLOUD_URL` 指向入口地址，`HARNESS_RUNNER_TOKEN` 和节点 ID 与云端配置一致。Mac 上分别启动 Appium 和执行器，手机连到 Mac。

## 验证

- `npm run check` 验证类型。
- `npm test` 覆盖租约、掉线、批次顺序、恢复和累计报告。
- `npm run build` 生成 Mastra 服务端产物。
