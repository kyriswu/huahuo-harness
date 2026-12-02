# GitHub 工作流

仓库使用 main 和 test 分支名称，与 huahuo-server 的 Actions 版本和检查流程保持一致。

PR 及 main、test 分支推送触发 Harness CI，在对比基线已通过 CI 时，按变更路径执行对应检查；基线失败、未完成或无法确认时执行全部检查。后台或发布脚本改动只运行后台检查；共享 Go Runner 改动同时运行 Linux 和 macOS 检查；工作流变更、无法确认改动范围及手动运行执行全部检查。后台执行锁文件安装、类型检查、测试和构建。Go 执行器在 Linux、桌面端在 macOS 执行竞态测试。汇总检查名为 Harness CI。

测试环境发布从 main 手动触发 Test Harness release。它要求同一 main 提交的 push CI 成功，构建 ARM64 镜像，以提交 SHA 命名并按镜像摘要部署。

GitHub 的 test Environment 限制为 main 分支，并保存 ALIYUN_ACCESS_KEY_ID 和 ALIYUN_ACCESS_KEY_SECRET 两个 Secrets。工作流经现有私有 OSS 中转镜像，每次运行获取临时 ACR 登录令牌和 30 分钟集群配置，再由现有 ECS 导入内网镜像仓库并访问 ACK。集群配置使用临时证书加密传输，结束时删除临时文件和 OSS 中转对象。

发布前核对团队测试环境并确认没有执行中的用例；排队任务随持久化数据库保留，发布后检查健康状态和鉴权设备列表，失败时恢复原镜像。

此工作流发布 Harness 后台。桌面内部预览包继续使用 desktop/scripts/build-macos.sh，测试环境现有 desktop-releases 初始化镜像负责提供已发布的安装包。
