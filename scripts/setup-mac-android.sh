#!/bin/bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/setup-mac-common.sh"

[[ "$(uname -s)" == Darwin ]] || fail '此脚本用于 macOS 上的安卓真机执行器。'

cd "$(dirname "${BASH_SOURCE[0]}")/.."
umask 077
mkdir -p .harness


usable_jdk() {
  local candidate=$1 version
  [[ -n "$candidate" && -x "$candidate/bin/java" && -x "$candidate/bin/javac" && -x "$candidate/bin/jarsigner" ]] || return 1
  version=$("$candidate/bin/javac" -version 2>&1) || return 1
  [[ "$version" =~ ^javac[[:space:]]+([0-9]+) && "${BASH_REMATCH[1]}" -ge 17 ]]
}

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
mkdir -p "$sdk"
sdk=$(cd "$sdk" && pwd -P)
export ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk"

adb_ready() {
  local help_text
  [[ -x "$sdk/platform-tools/adb" ]] || return 1
  help_text=$("$sdk/platform-tools/adb" help 2>&1) || return 1
  [[ "$help_text" == *"pair HOST"* ]]
}

build_tools_ready() {
  local tool
  for tool in "$sdk"/build-tools/*/aapt2; do
    if [[ -x "$tool" ]] && "$tool" version >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

sdk_packages=()
if ! adb_ready; then sdk_packages+=(platform-tools); fi
if ! build_tools_ready; then sdk_packages+=('build-tools;36.0.0'); fi
if (( ${#sdk_packages[@]} > 0 )); then
  system_jdk=$(/usr/libexec/java_home -v '17+' 2>/dev/null || true)
  jdk=''
  for candidate in "${JAVA_HOME:-}" '/Applications/Android Studio.app/Contents/jbr/Contents/Home' "$system_jdk"; do
    if usable_jdk "$candidate"; then
      jdk=$candidate
      break
    fi
  done
  if [[ -z "$jdk" ]]; then
    ensure_brew
    "$brew_bin" install openjdk@21
    jdk="$("$brew_bin" --prefix openjdk@21)/libexec/openjdk.jdk/Contents/Home"
  fi
  usable_jdk "$jdk" || fail '找不到可用的 JDK 17 或更新版本。'
  export JAVA_HOME="$jdk"
  export PATH="$JAVA_HOME/bin:$PATH"
  if [[ -x "$sdk/cmdline-tools/latest/bin/sdkmanager" ]]; then
    sdk_manager="$sdk/cmdline-tools/latest/bin/sdkmanager"
  elif command -v sdkmanager >/dev/null; then
    sdk_manager=$(command -v sdkmanager)
  else
    ensure_brew
    "$brew_bin" install --cask android-commandlinetools
    sdk_manager="$("$brew_bin" --prefix)/bin/sdkmanager"
  fi
  [[ -x "$sdk_manager" ]] || fail '找不到 Android SDK Manager。'
  "$sdk_manager" --sdk_root="$sdk" --install "${sdk_packages[@]}" \
    || fail 'Android SDK 安装未完成。若终端出现许可提示，请确认后重试。'
fi
adb_ready || fail '当前 Android Platform-Tools 的 adb 尚无法执行无线配对。'
build_tools_ready || fail 'Android SDK 中找不到可运行的 aapt2。'
export PATH="$sdk/platform-tools:$PATH"



env_file=$(mktemp .harness/mac-android.XXXXXX)
{
  printf 'export ANDROID_HOME=%q\n' "$sdk"
  printf 'export ANDROID_SDK_ROOT=%q\n' "$sdk"
  printf 'export HARNESS_ADB_PATH=%q\n' "$sdk/platform-tools/adb"
  for tool in "$sdk"/build-tools/*/aapt2; do
    if [[ -x "$tool" ]]; then printf 'export HARNESS_AAPT2_PATH=%q\n' "$tool"; break; fi
  done
  printf 'export PATH="$ANDROID_HOME/platform-tools":"$PATH"\n'
} > "$env_file"
mv "$env_file" .harness/mac-android.env

printf '%s\n' 'Mac 安卓真机工具已就绪。每个新的终端先执行 source .harness/mac-android.env。'
"$sdk/platform-tools/adb" version | sed -n '1,2p'
