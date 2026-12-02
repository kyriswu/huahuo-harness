# GitHub 工作流

仓库使用 main 和 test 分支，与 huahuo-server 的分支名称及 Actions 版本保持一致。

PR 及 main、test 分支推送触发 Harness CI。后台执行锁文件安装、类型检查、测试和构建。Go 执行器在 Linux、桌面端在 macOS 执行竞态测试。汇总检查名为 Harness CI。

测试环境发布从 main 手动触发 Test Harness release。它要求同一 main 提交的 push CI 成功，构建 ARM64 镜像，以提交 SHA 命名并按镜像摘要部署。发布前核对团队测试环境并确认当前没有待执行或执行中的用例，发布后检查健康状态和鉴权设备列表，失败时恢复原镜像。

GitHub 仓库的 test Environment 需要配置以下内容。

| 类型 | 名称 | 用途 |
| --- | --- | --- |
| Variable | ACR_REGISTRY | GitHub 执行机可访问的 ACR 公网域名 |
| Secret | ACR_USERNAME | 团队私有镜像仓库账号 |
| Secret | ACR_PASSWORD | 可持续使用的仓库凭据 |
| Secret | KUBE_CONFIG_DATA | Base64 编码、仅具有团队测试命名空间所需权限的 kubeconfig |

凭据缺失会在构建前报错。首次远端接入需要 GitHub 账号完成授权后创建私有仓库、推送提交，再运行一次 CI 验证。随后配置 test Environment 并执行测试发布验收。

此工作流发布 Harness 后台。桌面内部预览包继续使用 desktop/scripts/build-macos.sh，测试环境现有 desktop-releases 初始化镜像负责提供已发布的安装包。
