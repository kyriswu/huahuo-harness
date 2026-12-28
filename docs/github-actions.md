# GitHub 工作流

发布以本地验收完成为前提。

main、test 推送及 PR 自动运行类型、JavaScript 语法和 shell 语法检查。需要全量云端测试时，手动运行 Harness CI 并勾选 full_tests，才执行后台测试、构建和 Linux/macOS 竞态测试。

手动运行 main 分支的 Test Harness release 即可发布团队测试环境。流程为基础检查、构建镜像、部署、健康检查，失败时回滚。发布与真机用例执行解耦，排队任务和人工等待记录由持久化数据库保存。

test Environment 限制为 main，并通过 Secrets 保存 ALIYUN_ACCESS_KEY_ID 和 ALIYUN_ACCESS_KEY_SECRET。发布复用现有私有 OSS 和 ECS 中转，将镜像导入内网 ACR 后按摘要部署。临时 ACR 登录令牌和 30 分钟集群配置在运行时获取，集群配置经临时证书加密传输，结束时删除临时文件及中转对象。

桌面内部预览包继续使用 desktop/scripts/build-macos.sh，测试环境现有 desktop-releases 初始化镜像提供已发布的安装包。

## huahuo-server 版本发布

登录测试 Harness 后，从全局左侧菜单的「发布管理」直接打开以下页面。窄屏从页首「菜单」进入。

| 页面 | 团队操作 |
| --- | --- |
| 版本管理 | 可选的分支与任务记录。复制给 AI 时包含仓库、分支、验收条件和发布 Skill。 |
| 主线合并 | 读取 huahuo-server 的 main PR，显示作者、分支、差异、CI 和 GitHub 合并状态。Owner 核对后确认合并。 |
| 操作记录 | 查看团队的版本记录、历史申请和合并结果。 |

每位开发者使用自己的本机 AI 和 GitHub 身份。按 Server 仓库的 `.agents/skills/huahuo-release/SKILL.md` 验证候选并在 PR 中提供证据。测试由普通 test PR 触发，主线 PR 直接使用原分支。登记版本、额外申请、测试环境的当前提交均不作为主线合并条件。

Harness 只对本仓库当前可合并的 PR 提供确认。提交时重新核对 Owner 身份、原分支、主线基准、PR 对应的 Server CI 和 GitHub 分支规则。生产审批独立。

发布记录存放在 `HARNESS_DB_PATH` 旁的 `.promotions.sqlite`。Owner 连接有效期最多 30 分钟，90 秒内的一次性确认绑定已核对的 PR。数据库只保存版本、证据和操作记录。GitHub App 的用户回调沿用现有 `/api/harness/v1/promotions/callback`。
