#!/bin/bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/setup-mac-common.sh"

[[ "$(uname -s)" == Darwin ]] || fail '此脚本用于 macOS 上的 iOS 真机执行器。'

cd "$(dirname "${BASH_SOURCE[0]}")/.."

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
ensure_appium_dependencies appium-xcuitest-driver

env_file=$(mktemp .harness/mac-ios.XXXXXX)
{
  printf 'export DEVELOPER_DIR=%q\n' "$xcode"
  printf 'export PATH=%q:%q:"$PATH"\n' "$node_dir" "$npm_dir"
} > "$env_file"
mv "$env_file" .harness/mac-ios.env

printf '%s\n' 'Mac iOS 真机工具已就绪。每个新的终端先执行 source .harness/mac-ios.env。'
printf 'Xcode 开发者目录为 %s。\n' "$xcode"
printf '%s\n' '请在 Xcode 中配对 iPhone，在手机上确认信任此电脑并开启开发者模式，再用团队现有签名配置 WebDriverAgent。'
