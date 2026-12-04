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
    DEVELOPER_DIR="$candidate" xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1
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

[[ -n "$xcode" ]] || fail '请复用或准备完整 Xcode 的构建与签名工具，保留测试机系统。打开它并完成许可、首次启动和 iOS SDK 安装后重试。如果 Xcode 装在自定义位置，请用 DEVELOPER_DIR 指定。'
export DEVELOPER_DIR="$xcode"

umask 077
mkdir -p .harness
ensure_node
if [[ -n "$device_id" ]]; then
  signing_team=$(node --env-file-if-exists=.env --input-type=module -e '
    import defaultTeam from "./src/shared/ios-signing-team.json" with {type: "json"};
    const { HARNESS_CLOUD_URL, HARNESS_NODE_ID, HARNESS_RUNNER_TOKEN } = process.env;
    const cloud = URL.parse(HARNESS_CLOUD_URL ?? "");
    const local = cloud?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(cloud.hostname);
    if (!cloud || (!local && cloud.protocol !== "https:") || cloud.username || cloud.password || cloud.search || cloud.hash
      || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(HARNESS_NODE_ID ?? "")
      || !/^\S{32,}$/.test(HARNESS_RUNNER_TOKEN ?? "")) {
      throw new Error("请先在私有 .env 中配置团队提供的云端地址、此 Mac 的节点 ID 和执行器令牌。");
    }
    console.log(process.env.HARNESS_IOS_SIGNING_TEAM_ID ?? defaultTeam.id);
  ')
  /usr/bin/python3 scripts/check-ios-wda-signing.py --app "$wda_app" --udid "$device_id" --team "$signing_team"
fi


legacy_ios=''
if [[ -n "$device_id" ]]; then
  device_info=$(mktemp .harness/ios-device.XXXXXX)
  trap 'rm -f "$device_info"' EXIT
  if ! xcrun devicectl device info details --device "$device_id" --timeout 8 --quiet --json-output "$device_info" 2>/dev/null ||
      ! os_major=$(node scripts/ios-setup-device.mjs "$device_info" "$device_id" 2>/dev/null) || [[ "$os_major" -lt 17 ]]; then
    legacy_ios=${HARNESS_IOS_LEGACY_TOOL:-"$PWD/.harness/tools/go-ios-v1.3.2/ios"}
    if [[ ! -x "$legacy_ios" ]]; then bash scripts/setup-ios-legacy-tool.sh; fi
    [[ -x "$legacy_ios" ]] || fail '找不到 iOS 15/16 工具；请核对 HARNESS_IOS_LEGACY_TOOL，保留手机系统。'
    "$legacy_ios" lockdown get --udid="$device_id" > "$device_info" || fail '请解锁所选手机并确认信任这台 Mac。'
    os_major=$(node scripts/ios-setup-device.mjs "$device_info" "$device_id")
    [[ "$os_major" == 15 || "$os_major" == 16 ]] || fail '未核实这台手机的 CoreDevice 连接；请保留系统并检查配对状态。'
  fi
  if [[ -n "$legacy_ios" ]]; then
    "$legacy_ios" install --udid="$device_id" --path="$wda_app" || fail '旧版 iOS WDA 安装失败，请核对签名描述文件、最低系统版本与设备 UDID。'
    "$legacy_ios" image auto --udid="$device_id" --basedir="$PWD/.harness/ios-developer-images" || fail '请为所选手机准备对应的开发者调试镜像；保留手机系统。'
  else
    xcrun devicectl device install app --device "$device_id" "$wda_app" || fail 'WDA 安装失败。请核对设备配对、开发者模式及签名描述文件中的真机 UDID。'
  fi
fi

env_file=$(mktemp .harness/mac-ios.XXXXXX)
{
  printf 'export DEVELOPER_DIR=%q\n' "$xcode"
  printf 'export PATH=%q:%q:"$PATH"\n' "$node_dir" "$npm_dir"
  if [[ -n "$legacy_ios" ]]; then printf 'export HARNESS_IOS_LEGACY_TOOL=%q\n' "$legacy_ios"; fi
  if [[ -n "$device_id" ]]; then
    printf 'export HARNESS_WDA_UDID=%q\n' "$device_id"
    printf 'export HARNESS_WDA_BUNDLE_ID=%q\n' "$wda_bundle_id"
    printf 'export HARNESS_WDA_SIGNED_APP=%q\n' "$wda_app"
  fi
} > "$env_file"
mv "$env_file" .harness/mac-ios.env

if [[ -n "$device_id" ]]; then
  rm -f "$device_info"
  source .harness/mac-ios.env
  exec node --env-file-if-exists=.env scripts/local.mjs --runner-only
fi

printf '%s\n' 'Mac iOS 真机工具已就绪。每个新的终端先执行 source .harness/mac-ios.env。'
printf 'Xcode 开发者目录为 %s。\n' "$xcode"
printf '%s\n' '最低支持 iOS 15。保留手机系统并确认信任；iOS 16 及以上才按需开启开发者模式。iOS 15/16 使用 go-ios 旧协议，iOS 17 及以上使用 CoreDevice，再核对团队签名 WDA。'
