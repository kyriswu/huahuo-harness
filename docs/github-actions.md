# GitHub 工作流

发布以本地验收完成为前提。

main、test 推送及 PR 自动运行类型、JavaScript 语法和 shell 语法检查。需要全量云端测试时，手动运行 Harness CI 并勾选 full_tests，才执行后台测试、构建和 Linux/macOS 竞态测试。

手动运行 main 分支的 Test Harness release 即可发布团队测试环境。流程为基础检查、构建镜像、部署、健康检查，失败时回滚。发布与真机用例执行解耦，排队任务和人工等待记录由持久化数据库保存。

test Environment 限制为 main，并通过 Secrets 保存 ALIYUN_ACCESS_KEY_ID 和 ALIYUN_ACCESS_KEY_SECRET。发布复用现有私有 OSS 和 ECS 中转，将镜像导入内网 ACR 后按摘要部署。临时 ACR 登录令牌和 30 分钟集群配置在运行时获取，集群配置经临时证书加密传输，结束时删除临时文件及中转对象。

桌面内部预览包继续使用 desktop/scripts/build-macos.sh，测试环境现有 desktop-releases 初始化镜像提供已发布的安装包。
