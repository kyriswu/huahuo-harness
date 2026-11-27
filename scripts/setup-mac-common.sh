#!/bin/bash

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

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

ensure_node() {
  if ! node_ready; then
    ensure_brew
    "$brew_bin" install node@24
    export PATH="$("$brew_bin" --prefix node@24)/bin:$PATH"
    node_ready || fail 'Harness 需要 Node.js 24.15 或更高版本，以及 npm 10 或更高版本。'
  fi
  node_dir=$(dirname "$(command -v node)")
  npm_dir=$(dirname "$(command -v npm)")
}

ensure_appium_dependencies() {
  if ! npm ls --depth=0 --include=dev --silent >/dev/null 2>&1; then
    npm ci --include=dev --no-audit --no-fund
  fi
  node --input-type=commonjs -e '
    require.resolve("appium/package.json");
    require.resolve(process.argv[1] + "/package.json");
  ' "$1"
}
