#!/bin/sh
set -eu

if [ "$#" -lt 4 ] || [ "$#" -gt 5 ]; then
  printf 'Usage: %s RELEASE_DIR VERSION RUNNER_GO_BIN ANDROID_ADB_BIN [AAPT2_BIN]\n' "$0" >&2
  exit 2
fi
: "${HARNESS_DESKTOP_APP_SIGN_IDENTITY:?Set the existing Developer ID Application identity}"
: "${HARNESS_DESKTOP_PKG_SIGN_IDENTITY:?Set the existing Developer ID Installer identity}"
: "${HARNESS_DESKTOP_SIGN_TEAM_ID:?Set the existing signing team ID}"
: "${HARNESS_DESKTOP_NOTARY_PROFILE:?Set the existing notarytool keychain profile}"

if [ "${#HARNESS_DESKTOP_SIGN_TEAM_ID}" -ne 10 ] ||
    ! printf '%s\n' "$HARNESS_DESKTOP_SIGN_TEAM_ID" | LC_ALL=C grep -Eq '^[A-Z0-9]{10}$'; then
  printf 'Invalid Developer ID team.\n' >&2
  exit 2
fi
case "$1" in
  /*) release_directory=$1 ;;
  *) release_directory=$PWD/$1 ;;
esac
version=$2
desktop=$(cd "$(dirname "$0")/.." && pwd -P)
go_command=${HARNESS_DESKTOP_GO:-go}
arch=$("$go_command" env GOARCH)
host_arch=$("$go_command" env GOHOSTARCH)
work_directory=$(mktemp -d "${TMPDIR:-/tmp}/huahuo-runner-release.XXXXXX")
trap 'rm -rf "$work_directory"' EXIT
trap 'exit 1' HUP INT TERM

"$desktop/scripts/build-macos.sh" "$work_directory" "$version" "$3" "$4" "${5:-}"
package="$work_directory/HuahuoRunner-$version-macos-$arch.pkg"
response="$work_directory/notarization.plist"
completed=1
xcrun notarytool submit "$package" --keychain-profile "$HARNESS_DESKTOP_NOTARY_PROFILE" \
  --wait --timeout 30m --output-format plist > "$response" || completed=0
status=$(plutil -extract status raw -o - "$response" 2>/dev/null || printf 'unavailable')
if [ "$completed" -ne 1 ] || [ "$status" != Accepted ]; then
  submission=$(plutil -extract id raw -o - "$response" 2>/dev/null || printf 'unknown')
  printf 'Apple notarization was not accepted (%s, submission %s).\n' "$status" "$submission" >&2
  exit 1
fi
xcrun stapler staple "$package"

(
  cd "$desktop"
  GOARCH="$host_arch" CGO_ENABLED=1 "$go_command" run . --prepare-release \
    "$release_directory" "$arch" "$version" "$package" "$HARNESS_DESKTOP_SIGN_TEAM_ID"
)
