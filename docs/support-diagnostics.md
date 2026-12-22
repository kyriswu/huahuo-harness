# 花火 Harness 排障助手

诊断服务与现有真机测试服务各自运行在当前花火 Harness 平台的独立进程。Admin 先读取日志，诊断进程用 Mastra 回答用户当前的问题。每次只返回一段回答；证据不足时直接说明查不到或具体原因不清楚。

在当前测试 ACK 使用 `Dockerfile.diagnostics` 和 `deploy/kubernetes/diagnostics-test.yaml`。只从测试 Admin 内网开放连接。测试诊断进程沿用集群已有的 HTTPS 出网代理访问模型网关。在已授权的命名空间准备 Secret `huahuo-diagnostics-test` 的 `SIGNING_KEY` 和已验证的模型网关 HTTPS 443 地址 `OPENAI_BASE_URL`，同时在 Server 的测试私有配置设置同一份诊断签名密钥。密钥由环境独立维护，发布脚本仅检查其存在和格式。

在现有 **Test Harness release** 手动工作流中选择 `component=diagnostics`，其余选项使用默认。构建独立镜像、沿用既有测试私有镜像传输和 ACK 临时认证，部署并验证诊断 Service。诊断发布使用自己的镜像 tag 和 Deployment。健康验收包括签名请求和拒绝另一环境签名。现有真机测试的工作流默认仍选择 `harness`。

签名接口 `/v1/diagnostics/chat` 接收脱敏问题、最近最多四轮对话和本轮的少量证据，其中可以包含日志摘录及已关联的测试库和 Loki 事实。较测试 Admin 通过签名的 `/v1/diagnostics/step` 发送当前问题、附件概况和已完成的读取。Mastra 选择下一次工具调用，Admin 保存调用、执行只读工具并返回观测，直到模型给出回答。工具包括附件全文检索、仓库搜索、按行读代码、测试业务记录、关联服务日志和按路由及时间查看请求计数。截图通过 `/v1/diagnostics/image` 读取，同一张图可以按追问重新查看。模型使用已配置的测试模型网关，应用日志只记录状态。数据库账号、OSS 授权和查询范围均由 Admin 管理。

本机验证使用 `npm run check`、`node --import tsx --test test/support-diagnostics.test.ts` 和 `npm test`。对应花火 Server 管理后台负责日志包授权、实际数据库只读角色和 Loki 查询。后续接入正式环境时需为该环境登记单独签名密钥及其独立数据来源。当前只部署测试连接，未提供 IM 入口。
