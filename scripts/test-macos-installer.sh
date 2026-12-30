#!/usr/bin/env bash
# Exercise the app after copying it out of a read-only disk image. Use a
# temporary Applications folder, never replace a user's installed app.
set -euo pipefail
dmg=${1:?Pass a DMG file}
base=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/EchoRelay DMG.XXXXXXXX")
base=$(cd "$base" && pwd -P)
mnt="$base/image"
installed="$base/安装 Applications/EchoRelay.app"
attached=0
cleanup() {
  if [[ "$attached" == 1 ]]; then hdiutil detach "$mnt" || return 1; fi
  rm -rf -- "$base"
}
trap cleanup EXIT
sw_vers
hdiutil verify "$dmg"
mkdir -p "$mnt" "$(dirname "$installed")"
hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$dmg"
attached=1
test -d "$mnt/EchoRelay.app"
ditto "$mnt/EchoRelay.app" "$installed"
hdiutil detach "$mnt"
attached=0
codesign --verify --deep --strict --verbose=2 "$installed"
plist="$installed/Contents/Info.plist"
version=$(plutil -extract CFBundleShortVersionString raw "$plist")
identifier=$(plutil -extract CFBundleIdentifier raw "$plist")
binary="$installed/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$plist")"
test "$identifier" = "io.echorelay.desktop"
test "$version" = "$(node -p "require('./package.json').version")"
test -x "$binary"
for file in "$binary" "$installed/Contents/MacOS/echorelay-node" "$installed/Contents/Resources/resources/wecom/wecom-ax"; do
  lipo -verify_arch "$(uname -m)" "$file"
done
echo "PASS DMG copied, detached and verified $identifier $version $(uname -m)"
node scripts/test-installed-desktop.mjs "$binary"
rm -rf -- "$installed"
test ! -e "$installed"
echo "PASS removed isolated app copy"
