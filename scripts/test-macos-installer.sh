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
test "$(readlink "$mnt/Applications")" = /Applications
ditto "$mnt/EchoRelay.app" "$installed"
hdiutil detach "$mnt"
attached=0
codesign --verify --deep --strict --verbose=2 "$installed"
plist="$installed/Contents/Info.plist"
version=$(plutil -extract CFBundleShortVersionString raw "$plist")
identifier=$(plutil -extract CFBundleIdentifier raw "$plist")
minimum=$(plutil -extract LSMinimumSystemVersion raw "$plist")
binary="$installed/Contents/MacOS/$(plutil -extract CFBundleExecutable raw "$plist")"
test "$identifier" = "io.echorelay.desktop"
test "$version" = "$(node -p "require('./package.json').version")"
test "$minimum" = "$(node -p "require('./apps/desktop/src-tauri/tauri.conf.json').bundle.macOS.minimumSystemVersion")"
test -x "$binary"
for file in "$binary" "$installed/Contents/MacOS/echorelay-node" "$installed/Contents/Resources/resources/wecom/wecom-ax"; do
  lipo "$file" -verify_arch "$(uname -m)"
  codesign --verify --strict "$file"
  minos=$(xcrun vtool -show-build "$file" | awk '/minos/ {print $2}')
  echo "Checking $(basename "$file") minos=$minos, app minimum=$minimum"
  node -e '
    const [min, max] = process.argv.slice(1);
    const normalize = (v) => v.split(".").length === 2 ? v + ".0" : v;
    if (!/^\d+\.\d+(\.\d+)?$/.test(min) ||
        normalize(min).localeCompare(normalize(max), "en", { numeric: true }) > 0) process.exit(1);
  ' "$minos" "$minimum"
done
echo "PASS DMG copied, detached and verified $identifier $version $(uname -m)"
node scripts/test-installed-desktop.mjs "$binary"
rm -rf -- "$installed"
test ! -e "$installed"
echo "PASS removed isolated app copy"
