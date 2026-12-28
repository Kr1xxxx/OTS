#!/bin/zsh
# Makes the node-runtime that ships in the app: this Mac's architecture only, without the symbol table
# (113 MB → about 91 MB; Node's own crash reports lose their function names), signed again.
# Usage: mac-app/prepare-node-runtime.sh <node> <output> [signing identity, default "-" = ad-hoc]
#
# The same Node has to give the same bytes in every release, or each in-app update becomes a full
# download (OTSCarryOver in Info.plist): nothing here may depend on the time or the folder. CI runs it
# twice and compares. A Developer ID signature carries a time stamp and would break that; before
# releases are signed with one, keep the prepared file somewhere instead of making it anew each time.
set -euo pipefail

SOURCE="${1:?node binary}"; OUTPUT="${2:?output file}"; IDENTITY="${3:--}"
WORK="$(mktemp -d "${TMPDIR:-/private/tmp}/ots-node-runtime.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

if lipo -info "$SOURCE" 2>/dev/null | grep -q "Architectures in the fat file"; then
  lipo "$SOURCE" -thin "$(uname -m)" -output "$WORK/node-runtime"
else
  install -m 755 "$SOURCE" "$WORK/node-runtime"
fi
# Read before strip breaks the signature they are part of. Node needs its JIT entitlements under the
# hardened runtime, which only the Developer ID branch turns on.
codesign -d --entitlements :- "$WORK/node-runtime" > "$WORK/entitlements.plist" 2>/dev/null || true

strip -x "$WORK/node-runtime"

# macOS kills a program whose signature does not match its bytes, so it is signed again right away.
SIGN=(codesign --force --sign "$IDENTITY" --identifier com.local.tradeordersystem.node-runtime)
if [ "$IDENTITY" = "-" ]; then
  "${SIGN[@]}" --timestamp=none "$WORK/node-runtime"
else
  plutil -lint "$WORK/entitlements.plist" >/dev/null
  "${SIGN[@]}" --options runtime --timestamp --entitlements "$WORK/entitlements.plist" "$WORK/node-runtime"
fi
codesign --verify --strict "$WORK/node-runtime"
"$WORK/node-runtime" -e 'require("node:sqlite")' >/dev/null
install -m 755 "$WORK/node-runtime" "$OUTPUT"
echo "node-runtime: $(stat -f %z "$SOURCE") → $(stat -f %z "$OUTPUT") bytes, SHA-256 $(shasum -a 256 "$OUTPUT" | cut -d' ' -f1)"
