# 研发任务

在测试环境启用 `HARNESS_DEV_ENABLED=true`，使用持久化的 `HARNESS_DB_PATH`。研发任务和事件保存在相邻的 `.dev.sqlite` 文件中。团队登录按飞书租户及用户隔离任务。单机密码登录使用本机管理员身份。

默认清单来自 [huahuo-ai-tooling 的 0ccf8f0 版本](https://github.com/kyriswu/huahuo-ai-tooling/blob/0ccf8f0/repositories/registry.json)。将 `HARNESS_DEV_REGISTRY_PATH` 指向审核过的清单，重启服务即可更新后续任务的参考提交和依赖。任务创建时保存完整项目配置。检查项只表示建议检查，实际部署版本要另行核对。

在研发任务页面选择项目并填写验收条件。任务进入待审批后，点击「批准模拟执行」生成报告。Mastra 按任务编号保存审批快照，重复审批会返回 409。模拟 Runner 只列出计划检查和待核验条件。

从 Server 排障助手创建任务时，两个服务需使用一致的测试环境飞书账号及专用的 `HARNESS_DEV_SIGNING_KEY`。Server 通过 `POST /api/harness/v1/dev/diagnostics` 提交脱敏摘要。签名覆盖方法、路径、毫秒时间戳和请求体 SHA-256，以换行分隔并使用 HMAC-SHA256。时间窗口为 60 秒。相同用户和来源重复提交返回同一个任务编号，审批需要该用户的 Harness 管理会话。

使用管理员会话访问 `/api/harness/v1/dev/tasks`。创建时提交 title、summary、repositories 和 acceptance。使用 `GET /dev/tasks/:id` 查看任务及事件，使用 `POST /dev/tasks/:id/cancel` 提交空对象取消。
