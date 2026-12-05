#!/bin/sh
set -eu

if [ "$#" -lt 4 ] || [ "$#" -gt 5 ]; then
  printf 'Usage: %s OUTPUT_DIR VERSION RUNNER_GO_BIN ANDROID_ADB_BIN [AAPT2_BIN]\n' "$0" >&2
  exit 2
fi
case "$2" in
  *[!0123456789.]*) printf 'Invalid package version. Use MAJOR.MINOR.PATCH.\n' >&2; exit 2 ;;
esac
if ! printf '%s\n' "$2" | LC_ALL=C grep -Eq '^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}$'; then
  printf '%s\n' 'Invalid package version. Use MAJOR.MINOR.PATCH.' >&2
  exit 2
fi
output=$(mkdir -p "$1" && cd "$1" && pwd -P)
version=$2
runner=$3
adb=$4
for binary in "$runner" "$adb"; do
  if [ ! -f "$binary" ] || [ ! -x "$binary" ]; then
    printf 'Missing executable: %s\n' "$binary" >&2
    exit 2
  fi
done
runner=$(cd "$(dirname "$runner")" && printf '%s/%s\n' "$(pwd -P)" "$(basename "$runner")")
adb=$(cd "$(dirname "$adb")" && printf '%s/%s\n' "$(pwd -P)" "$(basename "$adb")")
desktop=$(cd "$(dirname "$0")/.." && pwd -P)
legacy_ios=${HARNESS_IOS_LEGACY_TOOL:-"$desktop/../.harness/tools/go-ios-v1.3.2/ios"}
if [ ! -x "$legacy_ios" ] || [ ! -f "$(dirname "$legacy_ios")/LICENSE" ]; then
  printf '%s\n' 'Prepare pinned go-ios v1.3.2 with bash scripts/setup-ios-legacy-tool.sh; set HARNESS_IOS_LEGACY_TOOL for a custom path.' >&2
  exit 2
fi
assembly=$(mktemp -d "${TMPDIR:-/tmp}/huahuo-runner-package.XXXXXX")
trap 'rm -rf "$assembly"' EXIT
trap 'exit 1' HUP INT TERM

go_command=${HARNESS_DESKTOP_GO:-go}
arch=$("$go_command" env GOARCH)
case "$arch" in
  arm64) macho_arch=arm64 ;;
  amd64) macho_arch=x86_64 ;;
  *) printf 'Unsupported macOS architecture: %s\n' "$arch" >&2; exit 2 ;;
esac
aapt2=${5:-}
if [ -z "$aapt2" ]; then
  sdk=${ANDROID_HOME:-$(dirname "$(dirname "$adb")")}
  for candidate in "$sdk"/build-tools/*/aapt2; do
    if [ -x "$candidate" ] && lipo -verify_arch "$macho_arch" "$candidate" 2>/dev/null; then
      aapt2=$candidate
    fi
  done
fi
if [ ! -f "$aapt2" ] || [ ! -x "$aapt2" ] || [ ! -f "$(dirname "$aapt2")/NOTICE.txt" ]; then
  printf 'Provide the SDK Build-Tools aapt2 binary and its adjacent NOTICE.txt on the packaging Mac.\n' >&2
  exit 2
fi
copy_arch() {
  source_binary=$1
  destination_binary=$2
  binary_archs=$(lipo -archs "$source_binary")
  if [ "$binary_archs" = "$macho_arch" ]; then
    install -m 0755 "$source_binary" "$destination_binary"
  else
    lipo -verify_arch "$macho_arch" "$source_binary"
    lipo -thin "$macho_arch" "$source_binary" -output "$destination_binary"
    chmod 0755 "$destination_binary"
  fi
}

agent_dir="$assembly/root/Library/LaunchAgents"
mkdir -p "$agent_dir"
install -m 0644 "$desktop/scripts/runner-agent.plist" "$agent_dir/com.hangzhouchuda.huahuo-runner.plist"
app="$assembly/root/Applications/花火 Runner.app"
bundle="$app/Contents"
mkdir -p "$bundle/MacOS" "$bundle/Resources/bin"
# Render the supplied artwork into the ten sizes used by macOS.
icons="$assembly/AppIcon.iconset"
mkdir -p "$icons"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$desktop/assets/AppIcon.png" --out "$icons/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$desktop/assets/AppIcon.png" --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$bundle/Resources/AppIcon.icns"
for language in zh-Hans en; do
  mkdir -p "$bundle/Resources/$language.lproj"
  printf '%s\n' '"CFBundleDisplayName" = "花火Harness";' '"CFBundleName" = "花火Harness";' > "$bundle/Resources/$language.lproj/InfoPlist.strings"
done
# The menu and the device worker share one Go executable.
copy_arch "$runner" "$bundle/MacOS/HuahuoRunner"
sips -z 72 72 "$desktop/assets/MenuTemplate.png" --out "$bundle/Resources/MenuTemplate.png" >/dev/null
copy_arch "$adb" "$bundle/Resources/bin/adb"
copy_arch "$legacy_ios" "$bundle/Resources/bin/ios"
install -m 0755 "$desktop/../scripts/check-ios-wda-signing.py" "$bundle/Resources/bin/check-ios-wda-signing.py"
install -m 0644 "$(dirname "$legacy_ios")/LICENSE" "$bundle/Resources/go-ios-LICENSE.txt"
copy_arch "$aapt2" "$bundle/Resources/bin/aapt2"
install -m 0644 "$(dirname "$aapt2")/NOTICE.txt" "$bundle/Resources/Android-build-tools-NOTICE.txt"
if [ -f "$(dirname "$adb")/NOTICE.txt" ]; then
  install -m 0644 "$(dirname "$adb")/NOTICE.txt" "$bundle/Resources/Android-platform-tools-NOTICE.txt"
fi
# Include the pinned Android test companions for one-time, operator-selected provisioning.
uia2=${HARNESS_UIA2_PACKAGE_DIR:-"$desktop/../node_modules/appium-uiautomator2-driver/node_modules/appium-uiautomator2-server"}
if [ ! -d "$uia2/apks" ]; then uia2="$desktop/../node_modules/appium-uiautomator2-server"; fi
set -- "$uia2"/apks/appium-uiautomator2-server-v*.apk
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  printf '%s\n' 'Provide the pinned appium-uiautomator2-server package to build the desktop installer.' >&2
  exit 2
fi
mkdir -p "$bundle/Resources/uiautomator2"
install -m 0644 "$1" "$bundle/Resources/uiautomator2/server.apk"
install -m 0644 "$uia2/apks/appium-uiautomator2-server-debug-androidTest.apk" "$bundle/Resources/uiautomator2/server-test.apk"
install -m 0644 "$uia2/LICENSE" "$bundle/Resources/uiautomator2/LICENSE"
# The optional, signed device-specific iOS helper is a plain resource. It
# is never installed on an iPhone by the Mac package or updater.
paired_wda=${HARNESS_MAC_PREVIEW_PAIRED_WDA_ZIP:-}
if [ -n "$paired_wda" ]; then
  if [ -n "${HARNESS_DESKTOP_APP_SIGN_IDENTITY:-}" ] || [ -n "${HARNESS_DESKTOP_PKG_SIGN_IDENTITY:-}" ] ||
      [ ! -f "$paired_wda" ] || ! /usr/bin/unzip -tq "$paired_wda" >/dev/null; then
    printf '%s\n' 'Provide an intact signed iOS helper archive for the team preview.' >&2
    exit 2
  fi
  install -m 0644 "$paired_wda" "$bundle/Resources/HarnessPairedWDA.zip"
fi
sed "s/BUILD_VERSION/$version/g" "$desktop/scripts/Info.plist" > "$bundle/Info.plist"
if [ -z "${HARNESS_DESKTOP_APP_SIGN_IDENTITY:-}" ] && [ -z "${HARNESS_DESKTOP_PKG_SIGN_IDENTITY:-}" ]; then
  plutil -insert HHInternalPreview -bool YES "$bundle/Info.plist"
elif [ -n "${HARNESS_DESKTOP_SIGN_TEAM_ID:-}" ]; then
  plutil -insert HHUpdateTeam -string "$HARNESS_DESKTOP_SIGN_TEAM_ID" "$bundle/Info.plist"
fi
plutil -lint "$bundle/Info.plist"
for binary in "$bundle/MacOS/HuahuoRunner" "$bundle/Resources/bin/adb" "$bundle/Resources/bin/aapt2" "$bundle/Resources/bin/ios"; do
  lipo -verify_arch "$macho_arch" "$binary"
done
if [ -n "${HARNESS_DESKTOP_APP_SIGN_IDENTITY:-}" ]; then
  for binary in "$bundle/Resources/bin/adb" "$bundle/Resources/bin/aapt2" "$bundle/Resources/bin/ios" "$app"; do
    codesign --force --options runtime --timestamp --sign "$HARNESS_DESKTOP_APP_SIGN_IDENTITY" "$binary"
  done
else
  codesign --force --sign - "$app"
fi
codesign --verify --deep --strict "$app"
set --
if [ -n "${HARNESS_DESKTOP_PKG_SIGN_IDENTITY:-}" ]; then
  set -- --sign "$HARNESS_DESKTOP_PKG_SIGN_IDENTITY"
fi
plutil -convert xml1 -o "$assembly/components.plist" -- "$desktop/scripts/Components.json"
pkgbuild --root "$assembly/root" --component-plist "$assembly/components.plist" --identifier com.hangzhouchuda.huahuo-runner.pkg \
  --version "$version" --install-location / \
  "$assembly/Runner.pkg"
sed -e "s/MACHO_ARCH/$macho_arch/" -e 's/enable_localSystem="true"/enable_localSystem="false"/' -e 's|<title>花火 Runner</title>|<title>花火Harness</title>|' "$desktop/scripts/Distribution.xml" > "$assembly/Distribution.xml"
package="$assembly/Product.pkg"
productbuild "$@" --distribution "$assembly/Distribution.xml" --package-path "$assembly" "$package"
domains=$(LC_ALL=C installer -dominfo -pkg "$package")
printf '%s\n' "$domains" | grep -Fxq CurrentUserHomeDirectory
[ "$domains" = CurrentUserHomeDirectory ]

# Keep one validated artifact per architecture, including concurrent builds.
# The lock is on the directory itself and is released by the OS on exit.
python3 - "$package" "$output" "$arch" "$version" <<'PY'
import fcntl, os, re, shutil, sys, tempfile
from pathlib import Path

package, output, arch, version = sys.argv[1:]
directory = Path(output)
pattern = re.compile(r'HuahuoRunner-((?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2})-macos-' + arch + r'\.pkg')
def order(value):
    return tuple(map(int, value.split('.')))
with tempfile.NamedTemporaryFile(prefix='.huahuo-build-', dir=directory, delete=False) as staged:
    try:
        with open(package, 'rb') as source:
            shutil.copyfileobj(source, staged)
        staged.flush()
        os.fchmod(staged.fileno(), 0o644)
        os.fsync(staged.fileno())
        lock = os.open(directory, os.O_RDONLY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            managed = [(item, m[1]) for item in directory.iterdir() if (m := pattern.fullmatch(item.name)) and item.is_file() and not item.is_symlink()]
            if any(order(prior) > order(version) for _, prior in managed):
                raise SystemExit('A newer package already exists for ' + arch)
            os.replace(staged.name, directory / ('HuahuoRunner-' + version + '-macos-' + arch + '.pkg'))
            for item, prior in managed:
                if prior != version:
                    item.unlink()
            os.fsync(lock)
        finally:
            os.close(lock)
    finally:
        Path(staged.name).unlink(missing_ok=True)
PY
