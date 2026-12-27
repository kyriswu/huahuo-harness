# GitHub 工作流

发布以本地验收完成为前提。

main、test 推送及 PR 自动运行类型、JavaScript 语法和 shell 语法检查。需要全量云端测试时，手动运行 Harness CI 并勾选 full_tests，才执行后台测试、构建和 Linux/macOS 竞态测试。

手动运行 main 分支的 Test Harness release 即可发布团队测试环境。流程为基础检查、构建镜像、部署、健康检查，失败时回滚。发布与真机用例执行解耦，排队任务和人工等待记录由持久化数据库保存。

test Environment 限制为 main，并通过 Secrets 保存 ALIYUN_ACCESS_KEY_ID 和 ALIYUN_ACCESS_KEY_SECRET。发布复用现有私有 OSS 和 ECS 中转，将镜像导入内网 ACR 后按摘要部署。临时 ACR 登录令牌和 30 分钟集群配置在运行时获取，集群配置经临时证书加密传输，结束时删除临时文件及中转对象。

桌面内部预览包继续使用 desktop/scripts/build-macos.sh，测试环境现有 desktop-releases 初始化镜像提供已发布的安装包。

## huahuo-server 从 test 合入 main

在测试环境登录飞书，打开 `/admin#releases`。团队成员可为当前 test 或候选 PR 提交申请，说明仅在本租户的 Harness 中可见。申请按版本和提交人去重。尚无 PR 时先登记申请，待 GitHub 上的自动提案流程核对测试部署和公网验收后创建 PR。申请和刷新页面都不会触发合并。

Owner 点击「验证 Owner 身份」并完成 GitHub 授权，核对差异、测试回执、CI 和目标提交后，点击「合并到 main」并再次确认。确认有效期 90 秒，提交或校验状态变化时需要刷新。合并使用 Owner 本人的 GitHub 用户令牌并指定 PR 头提交。GitHub 分支规则继续生效。生产发布仍需单独审批。若合并结果未知，先在 GitHub 核实 PR 状态。

- 仅在测试环境的飞书登录会话中开放。普通成员看到的公共仓库信息最多缓存 10 分钟。Owner 的核对读取实时数据，授权最多保留 30 分钟，断开、退出或服务重启后需要重新验证。申请和操作记录保存在 `HARNESS_DB_PATH` 旁的 `.promotions.sqlite` 文件中。
- 日常候选来自专用 App。核对两个分支、合并提交的父提交和文件差异、测试部署、验收与 PR 的 Server CI。单侧差异达到 300 个文件时无法确定比较结果是否完整，需人工复核。首次安装提案流程的 Server PR #533 单独标识并固定原始版本，只检查该 PR 和 CI。合并后不再展示该入口。
- 私有 GitHub App 只安装在 huahuo-server，允许 Contents 和 Pull requests 读写，Actions 和 Checks 只读。用户回调为测试站点的 `/api/harness/v1/promotions/callback`。Harness 的 test 环境变量 `HARNESS_PROMOTION_CLIENT_ID` 和密钥 `HARNESS_PROMOTION_CLIENT_SECRET` 在发布时注入。两者均未配置时新部署可先接受申请。
- Server 的 server-promotion 环境独立保存 `SERVER_PROMOTION_CLIENT_ID` 和 `SERVER_PROMOTION_PRIVATE_KEY`。签名私钥只供 GitHub Actions 使用。仓库变量 `SERVER_PROMOTION_ENABLED` 控制后续自动提案。关闭时设为 `false`。如需停止 GitHub 写入，在 GitHub 暂停该 App 的仓库安装并撤销用户授权。移除工作流密钥不会自动清除已部署的 Kubernetes Secret。
