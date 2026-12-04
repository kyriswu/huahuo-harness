#!/bin/bash
set -euo pipefail

# Only run for an iOS 15/16 device or when assembling a Mac Runner package.
# Universal upstream artifact and its GitHub-published SHA-256 are pinned.
[[ "$(uname -s)" == Darwin ]] || { echo 'The legacy iOS helper is for macOS.' >&2; exit 1; }
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
target=${1:-"$root/.harness/tools/go-ios-v1.3.2"}
mkdir -p "$target"
target=$(cd "$target" && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/huahuo-ios-helper.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
curl --fail --location --proto '=https' --tlsv1.2 --max-time 180 \
  'https://github.com/danielpaulus/go-ios/releases/download/v1.3.2/go-ios-mac.zip' -o "$scratch/helper.zip"
printf '%s  %s\n' '100f225bfdd039081bcbdaf45029df3e67032673f3e0ca1fa3c050898c230c57' "$scratch/helper.zip" | shasum -a 256 -c - >&2
unzip -q "$scratch/helper.zip" ios -d "$scratch"
curl --fail --location --proto '=https' --tlsv1.2 --max-time 30 \
  'https://raw.githubusercontent.com/danielpaulus/go-ios/v1.3.2/LICENSE' -o "$scratch/LICENSE"
printf '%s  %s\n' 'd368be6f632f8f928369c6f1923cf2f884a1ae42a5f0dd218acd96f9bcfa75b4' "$scratch/LICENSE" | shasum -a 256 -c - >&2
install -m 0755 "$scratch/ios" "$target/ios"
install -m 0644 "$scratch/LICENSE" "$target/LICENSE"
printf 'export HARNESS_IOS_LEGACY_TOOL=%q\n' "$target/ios"
