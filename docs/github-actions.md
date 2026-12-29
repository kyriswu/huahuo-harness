# GitHub 工作流

发布以本地验收完成为前提。

main、test 推送及 PR 自动运行类型、JavaScript 语法和 shell 语法检查。需要全量云端测试时，手动运行 Harness CI 并勾选 full_tests，才执行后台测试、构建和 Linux/macOS 竞态测试。

手动运行 main 分支的 Test Harness release 即可发布团队测试环境。流程为基础检查、构建镜像、部署、健康检查，失败时回滚。发布与真机用例执行解耦，排队任务和人工等待记录由持久化数据库保存。

test Environment 限制为 main，并通过 Secrets 保存 ALIYUN_ACCESS_KEY_ID 和 ALIYUN_ACCESS_KEY_SECRET。发布复用现有私有 OSS 和 ECS 中转，将镜像导入内网 ACR 后按摘要部署。临时 ACR 登录令牌和 30 分钟集群配置在运行时获取，集群配置经临时证书加密传输，结束时删除临时文件及中转对象。

桌面内部预览包继续使用 desktop/scripts/build-macos.sh，测试环境现有 desktop-releases 初始化镜像提供已发布的安装包。

## Server 和 Agent 发布

登录测试 Harness 后，从全局左侧菜单的「发布管理」直接打开以下页面。窄屏从页首「菜单」进入。

| 页面 | 团队操作 |
| --- | --- |
| 主线合并 | 分别列出 huahuo-server 和 huahuo-agent 已通过 CI 且可合并的 main PR。Owner 核对作者、分支、差异和 CI 后选择「仅合并」或「合并并发布」。 |
| 操作记录 | 查看团队的版本记录、历史申请和合并结果。 |

每位开发者使用自己的本机 AI 和 GitHub 身份。按 Server 仓库的 `.agents/skills/huahuo-release/SKILL.md` 验证候选并在 PR 中提供证据。测试由普通 test PR 触发，主线 PR 直接使用原分支。登记版本、额外申请、测试环境的当前提交均不作为主线合并条件。

「仅合并」会运行 main CI 并生成摘要。「合并并发布」的确认框显示上次成功上线的提交和运行链接、到本次合并结果的累计业务变更，以及发布清单提示。基准或差异无法核实时显示待核对。Owner 在 Harness 确认一次。合并后，Harness 核对合并提交的两个父提交，等待同一提交的 main CI 和自动触发的发布检查通过，再以 Owner 身份批准该次运行的 production 环境。GitHub 继续执行原有部署流程。操作记录会提供发布链接和最终状态。

两个仓库都使用 Huahuo Harness GitHub App。安装范围限定为 huahuo-server 和 huahuo-agent，代码、拉取请求和部署读写，Actions 和检查只读。变更权限后需重新连接 GitHub。审批前若主线变化、检查失败、Owner 授权失效或等待超过 25 分钟，Harness 会停止自动审批。审批请求结果不明确时只显示待核对状态。

发布记录存放在 `HARNESS_DB_PATH` 旁的 `.promotions.sqlite`。Owner 连接有效期最多 30 分钟，90 秒内的一次性确认绑定仓库、PR、提交和操作类型。授权只保留在内存中。若 Harness 在审批前重启，需到 GitHub 核对待审批运行。部署前在 Huahuo Harness GitHub App 添加 `https://harness.hzkeyouxiang.cn/api/harness/v1/releases/callback`。部署后验证 Owner 登录及历史记录，再移除旧回调。发布工作流优先使用 `HARNESS_GITHUB_CLIENT_ID` 和 `HARNESS_GITHUB_CLIENT_SECRET`，兼容原有 GitHub 配置。
