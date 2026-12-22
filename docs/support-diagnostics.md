# 花火 Harness 排障助手

诊断服务与现有真机测试服务各自运行在当前花火 Harness 平台的独立进程。诊断 HTTP 接口只接收来源后台提交的经过校验的诊断词和结构化事实，用来选择问题场景、生成客服解释及下一步核查信息。

在当前测试 ACK 使用 `Dockerfile.diagnostics` 和 `deploy/kubernetes/diagnostics-test.yaml`。只从测试 Admin 内网开放连接。在已授权的命名空间准备 Secret `huahuo-diagnostics-test` 的 `SIGNING_KEY`，同时在 Server 的测试私有配置设置同一份诊断签名密钥。密钥由环境独立维护，发布脚本仅检查其存在和格式。

在现有 **Test Harness release** 手动工作流中选择 `component=diagnostics`，其余选项使用默认。构建独立镜像、沿用既有测试私有镜像传输和 ACK 临时认证，部署并验证诊断 Service。诊断发布使用自己的镜像 tag 和 Deployment。健康验收包括签名请求和拒绝另一环境签名。现有真机测试的工作流默认仍选择 `harness`。

可选配置 `DIAGNOSTICS_MODEL` 和既有 OpenAI 模型凭据，仅在固定分类不能明确选择场景时用于识别诊断意图。模型仅收到识别出的诊断词，不能调用任何业务工具。默认的确定性分类及事实模板支持所有第一版场景。

本机验证使用 `npm run check`、`node --import tsx --test test/support-diagnostics.test.ts` 和 `npm test`。对应花火 Server 管理后台负责日志包授权、实际数据库只读角色和 Loki 查询。后续接入正式环境时需为该环境登记单独签名密钥及其独立数据来源。当前只部署测试连接，未提供 IM 入口。
