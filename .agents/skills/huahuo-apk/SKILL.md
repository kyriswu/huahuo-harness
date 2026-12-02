---
name: huahuo-apk
description: 将开发者指定的 Android APK 发布到花火 Harness 版本库，或查询可供下发和回归测试的构建。
---

使用开发者指定的团队站点，默认 https://harness.hzkeyouxiang.cn。Mac 首次发布时，让开发者在团队网页核对电脑名称，点「允许这台 Mac 发布 APK」。命令自动继续，以后直接发布。上传无需启动 Runner 服务或连接手机。

优先使用 Go Runner 自带的命令。macOS 可执行文件通常位于用户或系统「应用程序」中的 `花火 Runner.app/Contents/MacOS/HuahuoRunner`。将 runner 设为实际路径，将 apk_path 设为开发者指定的文件。

```sh
"$runner" apk publish "$apk_path"
"$runner" apk list
```

没有 Runner 或旧版命令提示缺少凭据时，读取同一团队站点的 /api/harness/v1/setup/apk.md，沿用其中的 Mac 网页授权流程。CI 已配置 HARNESS_CLOUD_URL 和 HARNESS_APK_PUBLISH_TOKEN 时可以直接上传，凭据仅从执行环境读取。

```sh
curl --fail-with-body --silent --show-error \
  -H "Authorization: Bearer ${HARNESS_APK_PUBLISH_TOKEN:?缺少版本库发布凭据}" \
  -H 'Content-Type: application/octet-stream' --data-binary "@$apk_path" \
  "${HARNESS_CLOUD_URL%/}/api/harness/v1/apk?publish=1"
```

Runner 命令返回的记录和 HTTP 回复中的 build 均包含 appId、versionName、versionCode、apkId。向开发者回报版本和构建号。相同文件重复提交会复用同一条记录。也可在已登录的后台打开「APK 版本库」上传。

查询版本时对同一服务的 `/api/harness/v1/android-builds` 发送带相同鉴权的 GET。可用 `appId` 过滤。发起 Android 批次时用 `androidBuild: "latest"` 选择下发时的最新版，用 `androidBuild: "<apkId>"` 指定构建，使用手机当前版本时省略版本字段。只有开发者要求运行测试才下发批次。
