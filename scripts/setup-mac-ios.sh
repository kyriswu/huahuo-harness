#!/bin/bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/setup-mac-common.sh"

[[ "$(uname -s)" == Darwin ]] || fail '此脚本用于 macOS 上的 iOS 真机执行器。'

cd "$(dirname "${BASH_SOURCE[0]}")/.."

device_id=''
wda_bundle_id=''
if [[ $# -ne 0 ]]; then
  [[ $# -eq 3 && "$1" == --connect ]] || fail '用法：bash scripts/setup-mac-ios.sh [--connect iPhone-UDID /path/to/WebDriverAgentRunner-Runner.app]'
  device_id=$2
  wda_app=$3
  [[ "$device_id" =~ ^([[:xdigit:]]{8}-[[:xdigit:]]{16}|[[:xdigit:]]{40})$ ]] || fail '请提供所选真机的 UDID。'
  [[ "$wda_app" == /* && "$wda_app" == *.app && -d "$wda_app" ]] || fail '请提供团队签好的 WDA .app 的绝对路径。'
  wda_runner_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$wda_app/Info.plist")
  [[ "$wda_runner_id" =~ ^[A-Za-z0-9][A-Za-z0-9.-]+\.xctrunner$ ]] || fail 'WDA 的 Bundle ID 应以 .xctrunner 结尾。'
  wda_bundle_id=$wda_runner_id
fi

xcode_ready() {
  local candidate=$1
  [[ -n "$candidate" && -d "$candidate" ]] || return 1
  DEVELOPER_DIR="$candidate" xcodebuild -version >/dev/null 2>&1 &&
    DEVELOPER_DIR="$candidate" xcodebuild -checkFirstLaunchStatus >/dev/null 2>&1 &&
    DEVELOPER_DIR="$candidate" xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1 &&
    DEVELOPER_DIR="$candidate" xcrun devicectl help >/dev/null 2>&1
}

selected_xcode=$(
  unset DEVELOPER_DIR
  xcode-select -p 2>/dev/null || true
)
xcode=''
for candidate in "${DEVELOPER_DIR:-}" "$selected_xcode" '/Applications/Xcode.app/Contents/Developer'; do
  if [[ -n "$candidate" && -d "$candidate/Contents/Developer" ]]; then
    candidate="$candidate/Contents/Developer"
  fi
  if xcode_ready "$candidate"; then
    xcode=$candidate
    break
  fi
done

[[ -n "$xcode" ]] || fail '请安装支持目标 iOS 版本的完整 Xcode，打开它并完成许可、首次启动和 iOS SDK 安装后重试。如果 Xcode 装在自定义位置，请用 DEVELOPER_DIR 指定。'
export DEVELOPER_DIR="$xcode"

umask 077
mkdir -p .harness
ensure_node
if [[ -n "$device_id" ]]; then
  node --env-file-if-exists=.env --input-type=module -e '
    const { HARNESS_CLOUD_URL, HARNESS_NODE_ID, HARNESS_RUNNER_TOKEN } = process.env;
    const cloud = URL.parse(HARNESS_CLOUD_URL ?? "");
    const local = cloud?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(cloud.hostname);
    if (!cloud || (!local && cloud.protocol !== "https:") || cloud.username || cloud.password || cloud.search || cloud.hash
      || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(HARNESS_NODE_ID ?? "")
      || !/^\S{32,}$/.test(HARNESS_RUNNER_TOKEN ?? "")) {
      throw new Error("请先在私有 .env 中配置团队提供的云端地址、此 Mac 的节点 ID 和执行器令牌。");
    }
  '
fi


if [[ -n "$device_id" ]]; then
  /usr/bin/codesign --verify --deep --strict "$wda_app" || fail '团队 WDA 签名校验失败。'
  xcrun devicectl device install app --device "$device_id" "$wda_app" || fail 'WDA 安装失败。请核对设备配对、开发者模式及签名描述文件中的真机 UDID。'
fi

env_file=$(mktemp .harness/mac-ios.XXXXXX)
{
  printf 'export DEVELOPER_DIR=%q\n' "$xcode"
  printf 'export PATH=%q:%q:"$PATH"\n' "$node_dir" "$npm_dir"
  if [[ -n "$device_id" ]]; then
    printf 'export HARNESS_WDA_UDID=%q\n' "$device_id"
    printf 'export HARNESS_WDA_BUNDLE_ID=%q\n' "$wda_bundle_id"
    printf 'export HARNESS_WDA_SIGNED_APP=%q\n' "$wda_app"
  fi
} > "$env_file"
mv "$env_file" .harness/mac-ios.env

if [[ -n "$device_id" ]]; then
  source .harness/mac-ios.env
  exec node --env-file-if-exists=.env scripts/local.mjs --runner-only
fi

printf '%s\n' 'Mac iOS 真机工具已就绪。每个新的终端先执行 source .harness/mac-ios.env。'
printf 'Xcode 开发者目录为 %s。\n' "$xcode"
printf '%s\n' '请在 Xcode 中配对 iPhone，在手机上确认信任此电脑并开启开发者模式，再用团队现有签名配置 WebDriverAgent。'
