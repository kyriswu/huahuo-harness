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
| 版本管理 | 登记版本或热修原分支，维护任务 PR、依赖和验收条件，复制任务指令给 AI。冻结后由 GitHub 准备送测 PR。在测试环境完成业务验收，再确认原提交。 |
| 主线合并 | 团队成员提交申请。Owner 验证本人 GitHub 身份，核对原分支、测试部署、隔离检查与本 PR 的 CI，点击合并并再次确认。 |
| 操作记录 | 查看本租户的登记、送测、验收、申请和合并记录。 |

团队从 `main` 建立原分支，自行决定任务拆分。版本和热修共用同一套规则。直接提交到原分支时可以留空任务 PR，填写时核对实际合入记录。送测使用原分支或基于当前 `test` 的临时分支。完成验收后，GitHub 独立运行原提交的 CI 并从同一原分支向 `main` 提 PR。主线、来源或范围变化时退回开发并复测。受控文件的维护 PR 还须验证完整文件列表、来源和 owner 身份。

发布记录存放在 `HARNESS_DB_PATH` 旁的 `.promotions.sqlite`。Owner 连接有效期最多 30 分钟，90 秒内的一次性确认绑定已核对的 PR。数据库只保存版本、证据和操作记录。GitHub App 的用户回调沿用现有 `/api/harness/v1/promotions/callback`。

测试 Harness 通过 OIDC 校验来自 Server 受保护主线工作流的请求。GitHub 只读取版本 ID、分支、冻结 SHA、PR 编号和验收证据。任务说明留在测试 Harness。Actions 在 `server-promotion` 环境使用原有 App 生成短期令牌。`SERVER_VERSION_RELEASE_ENABLED` 控制新版自动处理。手动 `preview` 可核对版本，`advance` 可立即处理。测试发布完成及每半小时的检查都会接续待办。生产审批独立。
