# 花火 Harness

团队成员通过 `huahuo-auth` 使用公司飞书身份进入 Admin。在同一浏览器访问另一个已接入的后台时沿用统一登录。Admin 管理设备、用例批次和报告。Mac 上的花火 Runner 可通过数据线或 Wi-Fi 连接手机执行任务，推荐有线。一个批次绑定一台设备，按清单顺序执行，每条用例完成后更新同一份 Markdown 报告。

「自动化测试总览」按 Mac Runner 展示当前连接和批次进度。右侧显示累计执行数据，并提供「批次与报告」和「设备分析」入口。在线 Runner、在线设备分别与登记数量对照，空闲和测试中的设备与在线设备数对照。每台真机使用从 Android 硬件序列号或 iPhone UDID 派生的设备码，换网、换端口或换 Mac 时沿用。

「设备分析」复用执行记录，按实际领取过用例的设备统计 Android / iOS 分布、参与次数和结果。通过率和失败率以通过、失败两类之和为分母，可打开设备最近的失败记录。累计执行时长只取有起止记录的已完成用例，包含人工等待。人工介入按实际发起请求计数。

## 同事首次接入 Mac

1. 在团队 Admin 打开「Runner 接入与更新」，点「复制给 Codex」。粘贴到**连接手机的 Mac** 上的 Codex。它会检查现有配置、补齐所选平台的工具，并在手机需要授权时提示。已配置的 Mac 添加下一台手机时复用同一入口。
2. macOS 13 或更新版本在「Runner 接入与更新 → 下载或更新 Mac Runner」按芯片下载 .pkg。安装后打开一次「花火Harness」。新 Mac 在浏览器里用团队账号确认绑定一次，以后沿用本机身份。菜单栏图标显示状态，也可以从这里检查客户端更新。
3. 推荐用数据线连接手机和 Mac。Android 开启 USB 调试，并在手机提示时允许这台 Mac。要使用无线时，让两者连到同一 Wi-Fi，在 Android 开启无线调试并按需配对。**iPhone 最低支持 iOS 15，保留测试机当前系统。**Mac 复用完整 Xcode 的签名与构建工具：iOS 15/16 通过随包 go-ios 的旧协议接入，iOS 17 及以上使用 CoreDevice（`devicectl`）。完成信任，iOS 16 及以上按需开启开发者模式，在访达启用 Wi-Fi 显示。让 Codex 核对团队签名的 WebDriverAgent（WDA）已装在目标 iPhone 上，并在本机设置中核对此设备的 WDA Bundle ID。
4. 在团队 Admin 的首页「Runner 与设备」按 Mac 名称找到节点及手机。点「准备设备」，等状态变为「可用」即可完成接入。若还要验证花火界面，在「发起测试」选这台手机，确认一条只读可见性检查并核对批次报告。

Mac 菜单栏 Runner 的安装和更新见[桌面端说明](desktop/README.md)。Linux Android 容器及 CLI 部署见[Go Runner 说明](runner-go/README.md)。

## 用 Docker 开发

首次运行时执行 `npm run setup` 生成本机私有的 `.env`，然后启动云端服务。

```sh
docker compose up --build -d
```

打开 `http://127.0.0.1:4111/admin`。团队实例会跳转到花火统一登录。仅在独立本机演示且尚未配置统一登录时，使用本机初始化的账号和密码。如果本机端口已占用，可用 `HARNESS_HOST_PORT=4112 docker compose up --build -d`，并把 Mac 执行器的 `HARNESS_CLOUD_URL` 指向新端口。

Compose 使用命名卷保存 `/data/cloud.sqlite`、`/data/chat.sqlite` 和 `/data/reports`。重建容器会继续使用同一个卷。应用进程以 UID 1000 运行，`/healthz` 验证凭证配置、SQLite 初始化和报告目录写权限。

## 从源码运行 Go Runner

同事从「Runner 接入与更新」取得的桌面包内置同一个 Go 执行器、ADB 和 AAPT2。开发机也可以从源码启动。在仓库根目录执行：

```sh
mkdir -p .harness/bin
(cd runner-go && go build -trimpath -o ../.harness/bin/runner-go ./cmd/runner-go)
npm run setup
npm run local
```

`npm run local` 启动本机 Mastra Admin 并优先复用已安装的菜单栏 Runner。连接已有团队 Admin 时用 `npm run runner`。纯 Go 二进制也可以直接执行 `runner-go run --config /绝对路径/config.json`。私有配置文件的权限为 0600。源码入口优先读取 `HARNESS_GO_RUNNER_CONFIG`，其次读取 `.harness/runner-go.json` 或已绑定桌面端的配置。Mac 的默认检查点目录与桌面端一致，同一目录由进程锁独占。

Android 有线连接在手机上允许 USB 调试即可。选择无线时，首次配对请在同一 Wi-Fi 上使用无线调试。源码版可以用 `bash scripts/setup-mac-android.sh` 准备 ADB 和 AAPT2，随后执行 `source .harness/mac-android.env`。安装包自带的工具可直接用。普通控件通过系统树定位，Android XPath 和复杂 UiSelector 使用手机上的 UiAutomator2，整个用例由 Go 持有租约。要为新手机准备这两个辅助包，按「Runner 接入与更新」的接入说明操作。花火测试不申请定位权限。

iPhone 最低支持 iOS 15。首次连接复用完整 Xcode，保留手机系统并确认信任；iOS 16 及以上才有开发者模式开关。iOS 15/16 先挂载匹配的开发者镜像，由随包 go-ios 启动现有团队签名 WDA，无需让新版 Xcode 直接调试旧手机。不要因工具或模拟器不可用要求升级测试机。已有团队签名 WDA 时，在桌面客户端为该手机填写实际的 `.xctrunner` Bundle ID。源码版也可运行 `bash scripts/setup-mac-ios.sh --connect <UDID> /绝对路径/WebDriverAgentRunner-Runner.app`。日常任务推荐保留数据线，也可使用已经配对的无线连接。

### iPhone 无线启动 WDA 出现 74

当报告显示「XCTest 与 Xcode 的控制会话未能建立（退出码 74）」时，花火的业务步骤可能还没有开始。2026 年 11 月 28 日，团队在一台 iPhone 11 上通过以下步骤恢复了无线测试。

1. **检查有线连接**。用数据线连接运行 Runner 的同一台 Mac，解锁 iPhone，并打开花火。只有系统弹出「信任此电脑」时才按提示确认。在后台首页找到这台 iPhone，点「已接线，检查有线连接」或「检查有线连接」。Runner 会核实设备码和当前 USB 隧道，使用已签名的 WDA 建立会话、读取应用窗口，再次核对传输方式。看到「有线连接正常」即可沿用数据线执行测试。若系统仍选择 Wi‑Fi，后台会保留受阻状态。
2. **需要验证无线时**。iPhone 和 Mac 保持同一 Wi‑Fi，把花火留在前台，拔线后点「已拔线，检查无线连接」。这次检查有独立的运行编号。Runner 确认读取前后均使用同一部手机的无线隧道，并取得窗口回执后，再继续无线业务测试。
3. **有线也失败**。保留两次运行编号，先看 Xcode 最早的错误。提示密码时解锁手机；提示启动安全或签名错误时核对 WDA 签名、描述文件及开发者模式。两种连接都在 XCTest 握手处报 74 时，维护人可在同一设备上用 Xcode 的 WDA 工程做原生对照，并对齐失败时间和系统错误码。暂时没有数据线时，可在首页重试当前连接。悬停或点击设备行最右侧的圆形信息图标，再点「查看完整记录」可查看上次检查。

**获取本机证据**。在失败用例的批次报告中找到诊断编号，到执行它的 Mac 查看 `~/Library/Application Support/com.hangzhouchuda.huahuo-runner/runner-state/wda-diagnostics/<诊断编号>/`。自定义状态目录时，在该目录下找 `wda-diagnostics`。先读 `summary.json` 和可用的 `host.txt`；需要时间线时，用 Xcode 打开保留下来的 `wda.xcresult`。每台 Mac 最多保留最近 3 份，单份原始归档上限为 8 MiB。超限或归档缺失时保留已取得的摘要。报告里的 VPN 状态和连接方式是退出后的采样，判断原因还需结合握手记录。

**在后台查故障**。在用例详情展开「这台设备最近的故障」，或打开批次报告，查看运行编号、失败阶段、已观测到的信号和本机证据编号。维护人可用现有操作员凭据请求 `GET /api/harness/v1/diagnostics?component=wda&code=xctest-exit-74`，按 `deviceId` 或 `runId` 缩小范围。Android 的 ADB、UiAutomator2 和 Runner 用例会话错误也可通过同一接口查询。云端保存结构化摘要，原始 Xcode 归档留在运行这次用例的 Mac。

### 两台 Mac 连接同一个 Admin

同事在各自的 Mac 上用团队账号确认绑定即可。节点按本机安装身份区分，同名 Mac 和同一账号也可以分别上线。

使用预配置令牌的执行器可在服务端私有配置设置 `HARNESS_RUNNER_NODES`。它是一个从节点 ID 到令牌的 JSON 对象。每台 Mac 使用独立的至少 32 字符令牌，与操作者令牌也不同。

```dotenv
HARNESS_RUNNER_NODES='{"mac-a":"<mac-a 的独立令牌>","mac-b":"<mac-b 的独立令牌>"}'
```

每台 Mac 的私有 `.env` 只填自己的节点 ID 和令牌。两台使用同一个可达的 HTTPS `HARNESS_CLOUD_URL`。`localhost` 只用于服务和 Runner 在同一台 Mac 的本地联调。试跑时让每台 iPhone 只连一台执行 Mac，分别在设备列表准备并下发一条只读检查，核对两个报告的设备 ID。

源码联调的云端需要 Node.js 24.15 或更新版本。执行节点使用私有配置中的 `deviceIds` 或环境模式的 `HARNESS_DEVICE_IDS` 可限定允许执行的硬件哈希。第一次在首页对应的设备行点「准备设备」即可验证节点和手机，再下发当前页面的只读检查。

Android 可在「发起测试」随用例添加 APK，也可在回归时选择本地 APK。APK 只用于该批次。Runner 领到任务后核对文件摘要和包名，再在指定手机上安装。手机已有同一份 APK 时直接运行。留空时使用手机上已安装的版本。报告会记录任务指定的 APK 摘要，安装失败时会写明原因。

需要测试外部分发的构建时，可在提交任务时配置版本。

- **Android 在手机上下载**。填写 APK 的 HTTPS 下载地址、预期版本名和 SHA-256。Runner 用无线 ADB 打开手机浏览器，用户按 Android 提示下载并确认安装。Runner 读回花火的包名、版本和 APK 摘要，三项匹配后继续。花火装好后，Runner 核对构建和无线 ADB 连接。
- **Android 由 Runner 安装**。同样填写下载链接、版本和 SHA-256。Runner 优先复用校验匹配的本地缓存，必要时下载并核对后通过 ADB 安装。下载中途断线且有可续传的分片时，Runner 会在原任务内自动重试一次。覆盖安装保留应用数据。API 显式设定 `clearData: true` 时，会在该批次首条可执行用例前清空应用数据。
- **iOS TestFlight**。填写 Apple TestFlight 邀请链接、版本号和构建号。Runner 检查目标 iPhone 上的构建。需要安装时，Runner 用已准备好的 WebDriverAgent 打开邀请。WebDriverAgent 尚未就绪或无法建立会话时，iOS 17 及以上的 Runner 会尝试用 Xcode 自带的 `devicectl device process openURL` 让 iPhone 打开链接。系统没能打开时，可在 iPhone 上手动打开任务详情里的链接。请在 TestFlight 中确认安装。Runner 检测到版本号和构建号都匹配后开始测试。指定旧版时，在 TestFlight 的历史构建中选择对应版本。

Android 下载需在领取任务的 Mac 私有环境中用 `HARNESS_ANDROID_OSS_ALLOWED_ORIGINS` 填写受信 HTTPS 源。多个源用逗号分隔，填写协议、主机和非默认端口（如有）。Runner 下载短链接时，每一跳的 HTTPS 源都须在清单内。签名下载链接的有效期须覆盖任务排队和安装。安装进度会显示在设备状态和批次详情。等待期间，目标手机仍归该任务使用。手机在同一租约内重新连上后，Runner 会继续核对已经发起的安装，沿用原来的等待期限。开始用例前设备租约到期，后台会记录「安装准备中断」，设备重新连接后会复检。手机确认安装超时后，用例结束并显示「待人工确认安装」。报告保留实际原因，记录构建信息和摘要，隐藏下载地址。更新时请先更新后台，再更新各台 Mac 上的 Runner。

Android Runner 的 APK 缓存上限默认 1024 MiB，可通过 `HARNESS_ANDROID_OSS_CACHE_MIB` 配为 512–16384 MiB。同一批次只在首条可执行用例前触发安装。后续用例核对手机上的实际构建。如果用户未及时确认，后续用例会在版本核对时标为受阻，可安装完成后重新提交批次。

Mac Runner 运行期间使用系统 `caffeinate -i` 阻止空闲系统睡眠。屏幕仍可自动熄灭。手动睡眠、合盖导致的休眠、关机和网络中断仍按中断处理。退出 Runner 后系统自动释放保持唤醒状态。

首页「Runner 与设备」默认显示「全部节点」。每个节点会显示那台 Mac 的系统电脑名称，可以按节点筛选。`HARNESS_NODE_ID` 仍是节点的鉴权和调度标识。

任务、租约和待核对状态按设备的硬件哈希关联。手机的 USB 标识或无线地址变化后，排队任务仍属于同一台手机。同一执行器重新连上同一台手机时，会核对已保存的步骤。普通设备租约到期后 5 分钟内，如果当前是只读断言或等待、此前的操作都有回执且设备仍归原用例，执行器可重新取得独占权并从该步骤继续。人工等待沿用原来的截止时间。操作结果未确认时，同一台手机的所有连接都会暂停派单。核对后可以恢复剩余任务。

执行批次时，Runner 会在已核对身份的 Android 上尝试临时延长系统息屏时间至 60 分钟，电池供电也可用。遇到待核对操作，最多再保留 30 分钟的亮屏策略。Runner 写入前落盘原值，正常结束、取消或等待亮屏到期时恢复。设备断线时，原值保留到同一台手机重新连接后再恢复。系统或厂商策略可能限制实际息屏时间。Runner 监听本地设备的屏幕、锁屏变化，重新读取状态后以一次短 HTTP 请求通知云端。常规心跳负责节点存活，20 秒一次的状态核对补偿漏报，重新连接时重新读取。

iOS 17 及以上通过 CoreDevice 监听锁定通知，并分别上报是否需要密码、开机后是否已解锁过。iOS 15/16 使用周期核对和已运行的 WDA 会话补充当前是否锁屏；拿不到系统字段时报告未知。iOS 自动锁定时长由系统设置管理。自动化会话丢失时，Runner 会在现有租约内尝试重建一次会话，核对前台 App 后从已确认的步骤继续。点击回执丢失时，只读核对点击后应当新出现的界面或文字，证据不足时进入人工核对。批次报告按用例保留步骤回执、恢复说明及执行期间观测到的锁屏和连接变化。

执行器重启后会重新上报设备，并使用原状态目录核对检查点。

## 用例和报告

首页可从设备当前任务直接打开批次详情和报告。「批次与报告」可按批次名称或编号搜索、按状态筛选，每页显示 10 个批次。点「回归测试」，选择同平台真机及测试版本后确认。可以沿用原批次、选用同一应用先前指定的构建、使用设备上已安装的版本，或另选 Android APK / iOS TestFlight 构建。新批次复用原用例和顺序，单独记录执行与报告。详情和报告均可查看父批次和直接子批次，回归批次也可继续发起回归。

「发起测试」支持直接描述要验证的页面、按钮和结果，也可以仅上传测试清单。支持文本、Markdown、CSV、JSON、YAML、Word、Excel、含文本的 PDF，以及 PNG、JPEG、WebP。每次最多 4 个附件，单个 3 MB，总计 8 MB。支持的内容会被解析，无法读取的附件会显示原因。

配置 `OPENAI_API_KEY` 和 `HARNESS_PLANNER_MODEL=openai/gpt-6.1-terra` 后，Terra 负责把复杂需求和图片整理成用例。后台先显示可执行草稿，操作员核对并确认后才下发给可用设备。对话显示进度、逐条结果和可下载报告。未映射的条目随批次记录。结构化下发仍可使用批次 API。

共享 test 的云端和绑定到该站点的 Mac Runner 默认开启视觉恢复。其他环境可以在云端和源代码版 Runner 设置 `HARNESS_VISION_RECOVERY=1`，或在使用私有配置文件的 Runner 设置 `visionRecovery: true`。显式设为 `0` 或 `false` 可以关闭。Runner 在规则无法处理的界面中断时请求截图辅助，使用 `HARNESS_VISION_MODEL` 或规划模型，新用例默认每步最多 3 次恢复。Runner 每轮只尝试一个动作，例如等待、关闭已核对的弹窗或点按已确认的页面入口，随后按原断言重读真机控件。报告截图另由 `HARNESS_ALLOW_SCREENSHOTS` 控制。

单条用例最多 500 步。50 步以上的用例需要支持长用例的新版 Runner。普通步骤触发云端视觉恢复时，新版 Runner 为模型判断和按需复核留出约 1 分钟，真机控件读取时限照旧。

视觉判断默认沿用规划模型。用 `HARNESS_UTILITY_MODEL` 配置只读提取和摘要模型，默认 `openai/gpt-5.4-mini`。现场需要决定下一步时使用主模型，再由 Runner 核对原步骤和设备状态后执行。在测试对话中可单独提问，例如「只提取截图里的文字」或「只做日志摘要」。这类请求直接返回文字；同一条请求还要求判断通过条件或选择恢复动作时，走主模型。

Admin 支持 Markdown 标题、编号列表、普通段落和结构化 JSON。整理时会保留原文。已知的元素定位可直接用 `点击 accessibility id=元素标识`、`断言可见 id=元素标识` 或 `断言文本 id=元素标识 => 预期内容` 表达。较复杂的非统一清单可在已有模型权限下配置 `HARNESS_PLANNER_MODEL`，并提供经过确认的元素定位。无法可靠映射的用例标记为「未映射」，仍进入最终报告。

若单条用例需要留存公开只读文档的正文，可在测试对话另起一行写 `公开文档长截图：从「开头原文」到「末尾原文」`。结构化用例使用 `publicDocumentScreenshot: { "startText": "开头原文", "endText": "末尾原文" }`。请在确认用例草稿时核对范围。取得正文后可在报告中打开原图，只截到当前可见区域时报告会标明。截图仍受云端和 Runner 的截图开关控制。

每条用例的每次执行以运行 ID 区分，云端 SQLite 记录本次恢复的轮次和决定，Mac 保存当前步骤和待核对的操作。同批其他用例可以参考已经验证有效的恢复线索，回归批次有自己的记录。测试对话生成的用例文档会列出这条用例额外允许用于找回页面的入口。

常规失败会写进报告后继续跑下一条。已配置的权限弹窗按当前用例选择指定按钮。通知遮挡会在有限等待后重新定位，切出花火则尝试拉回前台并检查页面。操作结果不明时批次暂停，核对业务状态后在 Admin 点「确认恢复」。它从下一条继续，保留本条的待核对结果。

### 等待人工与现场核对

对话可以用 `等待人工「处理说明」直到看到「完成后的确切控件文字」` 表达一个人工步骤。复杂或容易同名的状态可在批次 API 使用 `action: "handoff"`、`prompt`、`target`，以及选填的 `expectedText` 和 `waitMs`。用同一 App 内唯一的完成证据，涉及登录时优先定位能确认测试账号的控件。首页在对应手机旁显示操作说明和完成条件。手机完成操作后，Runner 核对原步骤的预期结果并继续。只需重新查看现场时可点「重新检查」，多次复查沿用同一待办和截止时间。连接有效且连续五分钟没有进展时，后台再次提醒。任务已继续或等待已到期时，晚到的回复会失效。

执行中的每条用例都有独立的运行记录。点设备上的当前用例，在「现场补充」里可以随时说明刚才发生的事。手机状态变化、操作者的补充和经过核实的步骤回执都关联本次运行。新信息若在视觉分析期间到达，Runner 会重新观察，再决定下一步。回归测试新建运行记录，按新一轮的现场核验。

通知渠道可沿用已有飞书群机器人。在云端配置 `HARNESS_FEISHU_WEBHOOK_URL`、需要签名时的 `HARNESS_FEISHU_WEBHOOK_SECRET`，以及操作员可访问的 `HARNESS_FEISHU_ADMIN_URL`。卡片把操作员带回 Admin 提交决定。验证码、账号密码等一律在授权手机上输入；回复备注仅记录非敏感说明。用例计划、检查点与反馈沿用现有 SQLite，经过验证的人工完成记录可作后续用例的参考线索。

已有可发送卡片的飞书应用机器人时，可用 `.env.example` 的应用 ID、密钥、群 ID、回调加密配置和处理人 Open ID 开启原生卡片按钮。飞书回调订阅使用 `POST /api/harness/v1/integrations/feishu/handoff` 中对应项目的 API 路径。后台核对签名、应用和处理人，回复与 Admin 共用同一个请求。先在测试群核对配置。群自定义机器人继续通过链接进入 Admin。

需要把人工待办私聊发给批次发起人时，设置 `HARNESS_FEISHU_LOGIN_APP_ID` 为 `huahuo-auth` 实际使用的飞书应用 ID。可用 `HARNESS_FEISHU_DIRECT_APP_SECRET` 单独配置该应用的密钥，私聊卡片链接使用 `HARNESS_ADMIN_ORIGIN`。当通知与登录共用一个应用时，也可沿用 `HARNESS_FEISHU_APP_ID`、`HARNESS_FEISHU_APP_SECRET` 和 `HARNESS_FEISHU_ADMIN_URL`。发起人须处于机器人的可用范围内。升级前的批次和用服务令牌创建的批次沿用群通知渠道。

私聊卡片展示当前情况、需要执行的操作和完成条件。「打开测试待办」直接定位对应步骤，使用原有后台权限。断言复核已经保存截图且开启私聊图片时，卡片会附上截图。群卡片展示处理类型及入口，详细步骤在后台查看。

开启私聊卡片原生按钮时，在发卡应用的「事件与回调 → 回调配置」选择「将回调发送至开发者服务器」，订阅 `card.action.trigger`，请求地址填写 `https://harness.hzkeyouxiang.cn/api/harness/v1/integrations/feishu/direct-handoff` 或对应环境的 HTTPS 地址。飞书验证请求地址通过后还需发布应用版本。发布后在飞书里点一次「请 Runner 复查」，以实际收到的回执验收。

团队测试环境可在 `Test Harness release` 工作流中选择 `enable_feishu_direct`。工作流先检查测试集群到飞书的 HTTPS 连接，再引用统一登录的应用密钥并核验飞书应用令牌。

升级先部署后台，再更新 Runner。旧 Runner 不领取包含人工等待的用例。

报告可在 Admin 打开或下载。同一批次始终写入同一份 Markdown。直接在 Mac 上运行时默认写入 `.harness/reports/<batchId>.md`，容器内写入 `/data/reports/<batchId>.md`。SQLite 里的运行记录和报告可分别保存。截图上传默认关闭，需要时在云端和执行器分别设置 `HARNESS_ALLOW_SCREENSHOTS=1`。

## 发布到 Kubernetes

使用仓库根目录的 `Dockerfile` 构建和发布镜像，镜像架构应包含集群节点的平台。把 [Kubernetes 清单](deploy/kubernetes/harness.yaml) 的 `image` 改为已发布的版本或摘要。清单启动一个 Pod，使用集群默认的 StorageClass 申请 1 GiB 持久卷，并提供 ClusterIP 服务。

单 Pod 独占 SQLite 数据目录，发布时采用 `Recreate`。选择支持文件锁的块存储类，存储驱动应支持 `fsGroup: 1000`。备份时将 SQLite 数据和报告目录一起纳入现有的持久卷备份流程。

把 `HARNESS_NAMESPACE` 设置为目标命名空间，并在该命名空间提供名为 `huahuo-harness-env` 的 Secret。配置 `HARNESS_OPERATOR_TOKEN`。网页登录在统一中心登记 `huahuo-harness@环境名`，回调设为公开入口的 `/api/harness/v1/session/feishu/callback`。在 Secret 中设置 `HUAHUO_AUTH_URL`、`HUAHUO_AUTH_PUBLIC_ORIGIN`、`HUAHUO_AUTH_ENVIRONMENT`、专属的 `HUAHUO_AUTH_CLIENT_SECRET` 和 `HARNESS_ADMIN_ORIGIN`。登录完成后回到原来打开的批次、报告或人工确认页。多节点使用 `HARNESS_RUNNER_NODES`，单节点可继续使用 `HARNESS_RUNNER_TOKEN` 和 `HARNESS_NODE_ID`。启用统一登录后，网页登录只接受中心签发的一次性票据。点「退出登录」结束 Harness 会话，登录页的「切换统一登录账号」可结束此浏览器在中心的登录。可按需配置测试 App ID 以及现有的 OpenAI 模型变量。

```sh
kubectl -n "$HARNESS_NAMESPACE" apply -f deploy/kubernetes/harness.yaml
kubectl -n "$HARNESS_NAMESPACE" rollout status deployment/huahuo-harness
```

给 Mac 执行器配置集群现有的 HTTPS 入口，转发 `/admin` 和 `/api/harness/v1/` 到服务端口 4111。用例文件上传需要至少 12 MiB 的 HTTP 请求体上限，APK 上传入口 `/api/harness/v1/apk` 支持最大 512 MiB 的原始请求体。Mac 的 `HARNESS_CLOUD_URL` 指向入口地址，`HARNESS_RUNNER_TOKEN` 和节点 ID 与云端配置一致。Mac 上启动一个 Go Runner，手机用数据线或 Wi-Fi 连接该 Mac。

### Android 测试版本库

在后台「APK 版本库」可直接上传独立 APK。云端从清单读取包名、版本名称和构建号，复用现有 APK 存储。发起测试或回归时，选择手机当前版本、版本库中的指定构建，或该应用的最新版。最新版按 Android 构建号排序，同号优先最近发布的文件，创建批次时锁定 SHA-256。回归选择「沿用原批次」会复用原先锁定的 APK。安装沿用 Go Runner 的缓存、设备绑定和校验。

使用阿里云 OSS 时，在后台设置 `HARNESS_APK_OSS_BUCKET`、`HARNESS_APK_OSS_REGION`（例如 `oss-cn-beijing`）和已有 RAM 凭据，目录由 `HARNESS_APK_OSS_PREFIX` 指定，默认 `huahuo/harness/apks`。后台与 OSS 在同一阿里云地域时，可设置 `HARNESS_APK_OSS_INTERNAL=true` 使用内网 HTTPS。后台校验 APK 后写入私有对象，SQLite 只记版本信息。Runner 通过已有任务租约下载，无需 OSS 凭据。切换已有版本库时，应将旧 APK 通过发布入口重新上传并核对摘要。

本机开发环境用 `HARNESS_APK_DIR=var/storage/apks` 单独存放 APK。上传和任务下载共用该目录，每个文件以完整 SHA-256 命名。SQLite 保存版本索引，备份版本库时应同时保留数据库和 APK 目录。已有环境未设置此项时继续使用 `.harness/apks`。

开发同事可用 `$huahuo-apk` 或 `HuahuoRunner apk publish <文件.apk>`。首次在浏览器用团队账号点「允许这台 Mac 发布 APK」，此后本机自动复用授权。每次发布或查询都会核对账号是否仍有当前环境的权限。新电脑和旧版命令可沿用[团队发布说明](https://harness.hzkeyouxiang.cn/api/harness/v1/setup/apk.md)。CI 仍可通过 `HARNESS_CLOUD_URL` 和独立的 `HARNESS_APK_PUBLISH_TOKEN`（至少 32 字符）发布。云端镜像自带清单读取工具，本地后台可用 `HARNESS_AAPT2_PATH` 指向 aapt2。


## 验证

- `npm run check` 验证类型。
- `npm test` 覆盖租约、掉线、批次顺序、恢复和累计报告。
- 在 `runner-go` 下执行 `go test -race ./...` 验证原生执行器。
- `npm run build` 生成 Mastra 服务端产物。

### 花火 Auth 登录授权

在统一中心的「用户与角色」按环境设置「允许登录」或「禁止登录」，并按需为同事覆盖默认设置。允许登录的成员使用相同的 Harness 功能。业务角色目录地址为 `/api/harness/v1/roles`，登录与后续网页请求都会核对当前授权。Runner 与服务端 API 的机器凭据沿用各自的设置。

旧系统接入的实现边界、依据及实机验证范围见 [iOS 15 最低版本与旧协议接入](docs/ios-legacy-support.md)。
