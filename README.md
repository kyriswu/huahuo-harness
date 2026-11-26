# 花火 Harness

独立 Admin 管理设备、用例批次和报告。专用 Mac 用 Appium 操作测试机，领取的步骤和恢复规则都有版本。一个批次绑定一台设备，按清单顺序执行。每个用例有结果后，更新同一份 Markdown。

## 本机运行

使用 Node.js 24.15 或 26 及以上和 npm 10 及以上。依赖锁定在 `package-lock.json`。

1. 进入项目目录，执行 `npm ci` 安装锁定依赖，执行 `npm run setup` 生成私有的 `.env`。
2. 用 `npm run appium:setup` 检查平台驱动。Android 打开 USB 调试并允许这台 Mac。iPhone 在 Xcode 配对、信任并开启开发者模式，按团队现有签名配置 WebDriverAgent。两端都预装花火测试包。
3. 启动 `npm run local`。打开 `http://127.0.0.1:4111/admin`，以 `.env` 里的 `HARNESS_OPERATOR_TOKEN` 登录。
4. 在设备列表点击「准备设备」。首次准备安卓设备时，Appium 可能需要安装辅助 APK。允许手机上的安装提示并等设备进入「可用」，再用「测试对话」发送文字或附件。

`.env` 可用 `HARNESS_DEVICE_IDS` 限定允许执行的测试机。Android 模拟器需要显式设置 `HARNESS_ANDROID_EMULATOR_ID` 为目标 ADB 序列号。Appium 固定监听 `127.0.0.1`。iOS 可用 `HARNESS_WDA_XCCONFIG` 和 `HARNESS_WDA_BUNDLE_ID` 指向已有的签名配置。

后台扫描只读取设备清单。准备 Android 前会先核对测试包是否已安装。准备失败后保留原因，等在 Admin 点「重试准备」再试一次。

## 用例和报告

「测试对话」支持直接描述要验证的页面、按钮和结果，也可以仅上传测试清单。支持文本、Markdown、CSV、JSON、YAML、Word、Excel、含文本的 PDF，以及 PNG、JPEG、WebP。每次最多 4 个附件，单个 3 MB，总计 8 MB。支持的内容会被解析，无法读取的附件会显示原因。

配置 `OPENAI_API_KEY` 和 `HARNESS_PLANNER_MODEL=openai/gpt-5.4-mini` 后，复杂需求和图片可由模型整理。已知且明确的测试会自动下发给被选中的可用设备。对话显示进度、逐条结果和可下载报告。未映射的条目随批次记录。可在「进阶手动下发」配置结构化用例。

在云端和 Mac 执行器同时设置 `HARNESS_VISION_RECOVERY=1`，可在规则无法处理的界面中断时请求截图辅助，使用 `HARNESS_VISION_MODEL` 或规划模型。截图辅助每个步骤最多请求一次。执行器可以等待遮挡消失，或核对后关闭明确的无关弹窗，然后重新验证原断言。若仍失败，原因归入当前用例。只有操作结果无法确认时才暂停整个设备上的批次。截图仅用于这次辅助判断，报告截图另由 `HARNESS_ALLOW_SCREENSHOTS` 控制。

Admin 支持 Markdown 标题、编号列表、普通段落和结构化 JSON。整理时会保留原文。已知的元素定位可直接用 `点击 accessibility id=元素标识`、`断言可见 id=元素标识` 或 `断言文本 id=元素标识 => 预期内容` 表达。较复杂的非统一清单可在已有模型权限下配置 `HARNESS_PLANNER_MODEL`，并提供经过确认的元素定位。无法可靠映射的用例标记为「未映射」，仍进入最终报告。

常规失败会写进报告后继续跑下一条。已配置的权限弹窗按当前用例选择指定按钮。通知遮挡会在有限等待后重新定位，切出花火则尝试拉回前台并检查页面。操作结果不明时批次暂停，核对业务状态后在 Admin 点「确认恢复」。它从下一条继续，保留本条的待核对结果。

报告可在 Admin 打开或下载。运行中和完成后的 Markdown 文件使用同一个路径 `.harness/reports/<batchId>.md`。SQLite 里的运行记录和报告可分别保存。截图上传默认关闭，需要时在云端和执行器分别设置 `HARNESS_ALLOW_SCREENSHOTS=1`。

## 云端与 Mac 分开部署

云端项目执行 `npm ci`、`npm run build`、`npm start`，通过现有 HTTPS 反向代理暴露 `/admin` 和 `/api/harness/v1/`。用独立强随机值配置操作端和执行端凭证，设置持久卷上的 `HARNESS_DB_PATH`、`HARNESS_CHAT_DB_PATH` 和 `HARNESS_REPORT_DIR`，保持 Mastra 监听受保护的地址。Mastra 构建和任务队列都可以自托管。

专用 Mac 保留 Appium 和执行器。`HARNESS_CLOUD_URL` 指向管理员后台的 HTTPS 地址，`HARNESS_RUNNER_TOKEN` 与云端执行端凭证一致。分别运行 `npm run appium` 和 `npm run runner`。这两条进程可由现有的 Mac 进程管理工具常驻。云端日常发布用例、选择器和恢复规则，Mac 按需维护驱动和签名。

## 验证

- `npm run check` 验证类型。
- `npm test` 覆盖租约、掉线、批次顺序、恢复和累计报告。
- `npm run build` 生成 Mastra 服务端产物。
