export const apkPublisherGuide = `# 向团队版本库发布 Android APK

使用本页所在站点作为 HARNESS_CLOUD_URL，只上传开发者指定的文件。新版花火 Runner 可直接执行下面的命令，首次会打开团队登录页。确认后继续上传，此后在同一台 Mac 上自动复用授权。

~~~sh
"$HOME/Applications/花火 Runner.app/Contents/MacOS/HuahuoRunner" apk publish "$apk_path"
~~~

也可使用 /Applications 下的同名 App。如果当前环境已有 CI 发布凭据，沿用现有配置。

## 没有 Runner 或旧版命令提示缺少令牌时

Codex 可以用本机的 HTTPS 工具按下列顺序完成发布。整个流程无需安装 Runner 或连接手机。

1. 在本机用户的「Library/Application Support/com.hangzhouchuda.huahuo-runner」目录复用站点专属密钥。文件名是 config.json.apk-publisher.install- 加上站点 origin 的 SHA-256 前 16 位小写十六进制。origin 使用 HTTPS，不含路径和末尾斜杠。首次用系统安全随机数产生 32 字节，文件内容为 64 个小写十六进制字符，无换行。目录权限 0700，文件权限 0600。只接受本用户可读写的普通文件；并发创建时用私有临时文件加硬链接，已有文件优先。密钥只留在本用户机器，不写进项目或对话。
2. 向同一站点 POST /api/harness/v1/apk/publishers/start。Authorization 使用 Bearer 加空格，再加 hhp_ 和上一步的密钥。JSON 正文仅含 name，填写本机电脑名称。禁止跟随重定向转发凭据。
3. 返回 pending 时，打开同一站点的 /admin?apkPublisher=请求号，告诉开发者核对 Mac 名称及请求号前八位，点「允许这台 Mac 发布 APK」。每 3 秒用相同凭据重试上一步，直到 approved 或 expiresAt 到期。再次运行时沿用原密钥，已授权会直接返回 approved。
4. 使用同一凭据，将 APK 作为 application/octet-stream POST 到 /api/harness/v1/apk?publish=1，单包至多 512 MiB。返回 build.appId、versionName、versionCode、apkId（文件 SHA-256）。相同 APK 重发复用已有版本。只需查询时 GET /api/harness/v1/android-builds。

网页上传可以直接打开 /admin#versions。权限由团队账号决定。`;
