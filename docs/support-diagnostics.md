# 花火 Harness 排障助手

诊断服务与现有真机测试服务各自运行在当前花火 Harness 平台的独立进程。Admin 先读取日志，诊断进程用 Mastra 回答用户当前的问题。每次只返回一段回答；证据不足时直接说明查不到或具体原因不清楚。

在当前测试 ACK 使用 `Dockerfile.diagnostics` 和 `deploy/kubernetes/diagnostics-test.yaml`。只从测试 Admin 内网开放连接。测试诊断进程沿用集群已有的 HTTPS 出网代理访问模型网关。在已授权的命名空间准备 Secret `huahuo-diagnostics-test` 的 `SIGNING_KEY` 和已验证的模型网关 HTTPS 443 地址 `OPENAI_BASE_URL`，同时在 Server 的测试私有配置设置同一份诊断签名密钥。密钥由环境独立维护，发布脚本仅检查其存在和格式。

在现有 **Test Harness release** 手动工作流中选择 `component=diagnostics`，其余选项使用默认。构建独立镜像、沿用既有测试私有镜像传输和 ACK 临时认证，部署并验证诊断 Service。诊断发布使用自己的镜像 tag 和 Deployment。健康验收包括签名请求和拒绝另一环境签名。现有真机测试的工作流默认仍选择 `harness`。

签名接口 `/v1/diagnostics/chat` 接收脱敏问题、最近最多四轮对话和本轮的少量证据，其中可以包含日志摘录及已关联的测试库和 Loki 事实。较大文件通过 `/v1/diagnostics/search` 将问题转换为字面检索词，由 Admin 在整份文件中检索。优先使用测试 Harness 已配置的 `HARNESS_UTILITY_MODEL`，缺省时使用诊断 Deployment 中已验证的测试网关模型别名和既有 OpenAI 兼容服务配置，无模型工具、持久记忆或应用级正文日志。模型或服务不可用时，返回本次无法回答的原因。逐字节文件比对、业务账号、原始追踪号和查询凭据留在 Admin。

本机验证使用 `npm run check`、`node --import tsx --test test/support-diagnostics.test.ts` 和 `npm test`。对应花火 Server 管理后台负责日志包授权、实际数据库只读角色和 Loki 查询。后续接入正式环境时需为该环境登记单独签名密钥及其独立数据来源。当前只部署测试连接，未提供 IM 入口。
