#!/bin/zsh
# Packages a built app for GitHub Releases and proves the small update package works.
# Usage: scripts/package-mac-release.sh <TradeOrderSystem.app> <out-dir> <version> [--dmg]
#   TradeOrderSystem-<v>-mac-<arch>.zip        full app (first install fallback, older updaters)
#   TradeOrderSystem-<v>-mac-<arch>-small.zip  same app without the files in Info.plist OTSCarryOver
#                                              (node-runtime, AppIcon.icns; ~1.6 MB): the updater copies
#                                              its own ones in when their digests match
#   *.zip.sha256                               checksums for the release-page fallback
#   TradeOrderSystem-<v>-mac-<arch>.dmg        with --dmg
set -euo pipefail

APP="${1:?app path}"; OUT="${2:?output dir}"; VERSION="${3:?version}"; DMG="${4:-}"
ARCH="$(uname -m)"
ZIP="$OUT/TradeOrderSystem-$VERSION-mac-$ARCH.zip"
SMALL="$OUT/TradeOrderSystem-$VERSION-mac-$ARCH-small.zip"
WORK="$(mktemp -d "${TMPDIR:-/private/tmp}/ots-package.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"
# "<sha256>  <path in the bundle>" for every carried file, the format `shasum -c` reads.
CARRIED="$WORK/carried.sha256"
plutil -extract OTSCarryOver json -o - "$APP/Contents/Info.plist" |
  node -e 'const list = JSON.parse(require("node:fs").readFileSync(0, "utf8")); for (const [path, sha] of Object.entries(list)) console.log(`${sha}  ${path}`)' > "$CARRIED"
[ -s "$CARRIED" ]
mkdir -p "$WORK/small"
ditto "$APP" "$WORK/small/TradeOrderSystem.app"
while read -r _ file; do rm "$WORK/small/TradeOrderSystem.app/$file"; done < "$CARRIED"
ditto -c -k --sequesterRsrc --keepParent "$WORK/small/TradeOrderSystem.app" "$SMALL"
for file in "$ZIP" "$SMALL"; do
  (cd "$OUT" && shasum -a 256 "$(basename "$file")" > "$(basename "$file").sha256")
done

# Rebuild the app from the small zip exactly as AppUpdater does and require the same bundle.
mkdir -p "$WORK/check"
ditto -x -k "$SMALL" "$WORK/check"
CHECK_APP="$WORK/check/TradeOrderSystem.app"
(cd "$APP" && shasum -a 256 -c "$CARRIED")
while read -r _ file; do ditto --noextattr --norsrc "$APP/$file" "$CHECK_APP/$file"; done < "$CARRIED"
codesign --verify --deep --strict "$CHECK_APP"
diff -r "$APP" "$CHECK_APP"
echo "Small update package rebuilds the same signed app."

if [ "$DMG" = "--dmg" ]; then
  mkdir -p "$WORK/dmg-root"
  ditto "$APP" "$WORK/dmg-root/TradeOrderSystem.app"
  ln -s /Applications "$WORK/dmg-root/Applications"
  # Give the image a size instead of letting hdiutil estimate one from -srcfolder: Release run 77
  # (V3.155) failed with "No space left on device" inside /Volumes/<volume>/ because the estimate
  # was too small for the app. -size overrides the estimate (man hdiutil, -srcfolder); the margin
  # covers HFS+ overhead. UDZO compresses the free space away, so the dmg does not grow.
  SIZE_MB=$(( $(du -sm "$WORK/dmg-root" | cut -f1) * 11 / 10 + 64 ))
  hdiutil create -volname "外贸订单跟进系统 V$VERSION" -srcfolder "$WORK/dmg-root" \
    -size "${SIZE_MB}m" -fs HFS+ -ov -format UDZO \
    "$OUT/TradeOrderSystem-$VERSION-mac-$ARCH.dmg"
fi
ls -lh "$OUT"
