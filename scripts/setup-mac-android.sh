#!/bin/bash
set -euo pipefail

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ "$(uname -s)" == Darwin ]] || fail '此脚本用于 macOS 上的安卓真机执行器。'

cd "$(dirname "${BASH_SOURCE[0]}")/.."
umask 077
mkdir -p .harness

brew_command() {
  if command -v brew >/dev/null; then
    command -v brew
  elif [[ -x /opt/homebrew/bin/brew ]]; then
    printf '%s\n' /opt/homebrew/bin/brew
  elif [[ -x /usr/local/bin/brew ]]; then
    printf '%s\n' /usr/local/bin/brew
  else
    return 1
  fi
}

brew_bin=''
ensure_brew() {
  if [[ -n "$brew_bin" ]]; then return; fi
  if brew_bin=$(brew_command); then return; fi

  printf '%s\n' '正在准备 Homebrew。若系统要求管理员密码，请在本机终端确认。'
  local installer
  installer=$(mktemp .harness/brew-install.XXXXXX)
  if ! curl --fail --silent --show-error --location \
      https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh -o "$installer" \
      || ! /bin/bash "$installer"; then
    rm -f "$installer"
    fail 'Homebrew 安装未完成。完成本机系统提示后可重新执行。'
  fi
  rm -f "$installer"
  brew_bin=$(brew_command) || fail 'Homebrew 已运行安装程序，当前终端仍找不到 brew。'
}

node_ready() {
  local npm_version
  command -v node >/dev/null && command -v npm >/dev/null || return 1
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 15) ? 0 : 1)' || return 1
  npm_version=$(npm --version) || return 1
  [[ "${npm_version%%.*}" =~ ^[0-9]+$ && "${npm_version%%.*}" -ge 10 ]]
}

if ! node_ready; then
  ensure_brew
  "$brew_bin" install node@24
  export PATH="$("$brew_bin" --prefix node@24)/bin:$PATH"
  node_ready || fail 'Harness 需要 Node.js 24.15 或更高版本，以及 npm 10 或更高版本。'
fi
node_dir=$(dirname "$(command -v node)")
npm_dir=$(dirname "$(command -v npm)")

usable_jdk() {
  local candidate=$1 version
  [[ -n "$candidate" && -x "$candidate/bin/java" && -x "$candidate/bin/javac" && -x "$candidate/bin/jarsigner" ]] || return 1
  version=$("$candidate/bin/javac" -version 2>&1) || return 1
  [[ "$version" =~ ^javac[[:space:]]+([0-9]+) && "${BASH_REMATCH[1]}" -ge 17 ]]
}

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

if ! npm ls --depth=0 --include=dev --silent >/dev/null 2>&1; then
  npm ci --include=dev --no-audit --no-fund
fi
node --input-type=commonjs -e 'require.resolve("appium/package.json"); require.resolve("appium-uiautomator2-driver/package.json");'

env_file=$(mktemp .harness/mac-android.XXXXXX)
{
  printf 'export ANDROID_HOME=%q\n' "$sdk"
  printf 'export ANDROID_SDK_ROOT=%q\n' "$sdk"
  printf 'export JAVA_HOME=%q\n' "$jdk"
  printf 'export PATH=%q:%q:"$ANDROID_HOME/platform-tools":"$JAVA_HOME/bin":"$PATH"\n' "$node_dir" "$npm_dir"
} > "$env_file"
mv "$env_file" .harness/mac-android.env

printf '%s\n' 'Mac 安卓真机工具已就绪。每个新的终端先执行 source .harness/mac-android.env。'
"$sdk/platform-tools/adb" version | sed -n '1,2p'
