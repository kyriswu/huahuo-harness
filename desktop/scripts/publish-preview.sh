#!/bin/sh
set -eu

if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
  printf 'Usage: %s DATA_DIR VERSION ADB [AAPT2]\n' "$0" >&2
  exit 2
fi
desktop=$(cd "$(dirname "$0")/.." && pwd -P)
data=$(mkdir -p "$1" && cd "$1" && pwd -P)
version=$2
adb=$(cd "$(dirname "$3")" && printf '%s/%s\n' "$PWD" "$(basename "$3")")
aapt2=
if [ -n "${4:-}" ]; then aapt2=$(cd "$(dirname "$4")" && printf '%s/%s\n' "$PWD" "$(basename "$4")"); fi
go_command=${HARNESS_DESKTOP_GO:-go}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/huahuo-preview.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
unset HARNESS_DESKTOP_APP_SIGN_IDENTITY HARNESS_DESKTOP_PKG_SIGN_IDENTITY HARNESS_DESKTOP_SIGN_TEAM_ID
export CGO_ENABLED=1 MACOSX_DEPLOYMENT_TARGET=13.0 CGO_CFLAGS=-mmacosx-version-min=13.0 CGO_LDFLAGS=-mmacosx-version-min=13.0
(cd "$desktop" && GOARCH=$("$go_command" env GOHOSTARCH) "$go_command" build -tags production -o "$scratch/publisher" .)
for arch in arm64 amd64; do
  export GOARCH=$arch
  (cd "$desktop/../runner-go" && "$go_command" build -trimpath -ldflags='-s -w -extldflags=-mmacosx-version-min=13.0' -o "$scratch/runner-go" ./cmd/runner-go)
  "$desktop/scripts/build-macos.sh" "$scratch" "$version" "$scratch/runner-go" "$adb" "$aapt2"
done
for arch in arm64 amd64; do
  "$scratch/publisher" --prepare-preview "$data" "$arch" "$version" "$scratch/HuahuoRunner-$version-macos-$arch.pkg"
done
