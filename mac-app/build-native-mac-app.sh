#!/bin/zsh
set -euo pipefail

ROOT="${0:A:h}/.."
NATIVE="$ROOT/mac-app/native"
APP="$ROOT/mac-app/TradeOrderSystem.app"
STAGING_ROOT="$(mktemp -d "${TMPDIR:-/private/tmp}/trade-order-mac-build.XXXXXX")"
STAGING_APP="$STAGING_ROOT/TradeOrderSystem.app"
CONTENTS="$STAGING_APP/Contents"
MACOS="$CONTENTS/MacOS"
RESOURCES="$CONTENTS/Resources"
EXECUTABLE="$MACOS/TradeOrderSystem"
NODE_RUNTIME="$RESOURCES/node-runtime"
APP_VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
# 构建号要随版本单调递增：3.117 → 30117；直接去掉点号的话 4.0 → 40 会比 3117 还小。
BUILD_VERSION="$(( ${APP_VERSION%%.*} * 10000 + ${APP_VERSION#*.} ))"
CODE_SIGN_IDENTITY="${TRADE_CODE_SIGN_IDENTITY:--}"
cleanup() { rm -rf "$STAGING_ROOT"; }
trap cleanup EXIT

if [[ ! "$APP_VERSION" =~ '^[0-9]+\.[0-9]+$' ]]; then
  echo "VERSION 格式无效：$APP_VERSION" >&2
  exit 1
fi

NODE_SOURCE="${TRADE_NODE_SOURCE:-$(command -v node || true)}"
if [ -z "$NODE_SOURCE" ] || [ ! -x "$NODE_SOURCE" ]; then
  echo "未找到可打包的 Node.js 运行环境" >&2
  exit 1
fi

for source in \
  "$ROOT/mac-app/server.js" \
  "$ROOT/trade-order-system.html" \
  "$ROOT/trade-order-data.json" \
  "$ROOT/mac-app/AppIcon.icns"; do
  if [ ! -f "$source" ]; then
    echo "缺少构建源文件：$source" >&2
    exit 1
  fi
done

cd "$NATIVE"
# Layout regressions block packaging, not just an optional local check.
(cd "$ROOT" && npm run test:board-layout)
swift build -c release --product TradeOrderSystemNative
# The toolchain is the one named in server-rs/rust-toolchain.toml; the oldest system is LSMinimumSystemVersion below.
(cd "$ROOT/server-rs" && MACOSX_DEPLOYMENT_TARGET=13.5 cargo build --release --locked)

mkdir -p "$MACOS" "$RESOURCES"
install -m 755 "$NATIVE/.build/release/TradeOrderSystemNative" "$EXECUTABLE"
# The server is every .js directly in mac-app/ (scripts/helpers/server-files.js reads the same folder).
for module in "$ROOT"/mac-app/*.js; do
  install -m 644 "$module" "$RESOURCES/$(basename "$module")"
done
# The backend (server-rs/). The .js above and node-runtime stay as what the app falls back on (BackendSwitch.swift).
install -m 755 "$ROOT/server-rs/target/release/ots-server" "$RESOURCES/ots-server"
if [ "$CODE_SIGN_IDENTITY" = "-" ]; then
  codesign --force --sign - --identifier com.local.tradeordersystem.ots-server --timestamp=none "$RESOURCES/ots-server"
else
  codesign --force --options runtime --timestamp --sign "$CODE_SIGN_IDENTITY" --identifier com.local.tradeordersystem.ots-server "$RESOURCES/ots-server"
fi
install -m 644 "$ROOT/trade-order-system.html" "$RESOURCES/trade-order-system.html"
install -m 644 "$ROOT/trade-order-data.json" "$RESOURCES/trade-order-data.json"

# The small update package leaves out the files below; the in-app updater takes them from the running
# app when their digests match the new Info.plist (UpdatePolicy.carryOver). They are hashed in their
# final form, so everything that changes their bytes happens before this point.
"$ROOT/mac-app/prepare-node-runtime.sh" "$NODE_SOURCE" "$NODE_RUNTIME" "$CODE_SIGN_IDENTITY"
# Prebuilt and committed: built here from the PNG, its bytes could change with the build machine.
install -m 644 "$ROOT/mac-app/AppIcon.icns" "$RESOURCES/AppIcon.icns"
NODE_RUNTIME_SHA256="$(shasum -a 256 "$NODE_RUNTIME" | cut -d' ' -f1)"
APP_ICON_SHA256="$(shasum -a 256 "$RESOURCES/AppIcon.icns" | cut -d' ' -f1)"

cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>外贸订单跟进系统</string>
  <key>CFBundleExecutable</key>
  <string>TradeOrderSystem</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.local.tradeordersystem</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>外贸订单跟进系统</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$APP_VERSION</string>
  <key>CFBundleVersion</key>
  <string>$BUILD_VERSION</string>
  <key>OTSCarryOver</key>
  <dict>
    <key>Contents/Resources/AppIcon.icns</key>
    <string>$APP_ICON_SHA256</string>
    <key>Contents/Resources/node-runtime</key>
    <string>$NODE_RUNTIME_SHA256</string>
  </dict>
  <key>OTSNodeRuntimeSHA256</key>
  <string>$NODE_RUNTIME_SHA256</string>
  <key>OTSFeishuSettingsVersion</key>
  <integer>1</integer>
  <key>LSMinimumSystemVersion</key>
  <string>13.5</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSDownloadsFolderUsageDescription</key>
  <string>把「下载」里旧版本的安装包挪进废纸篓，只留最新 3 个版本。</string>
</dict>
</plist>
PLIST

plutil -lint "$CONTENTS/Info.plist" >/dev/null

# node-runtime (prepare-node-runtime.sh) and ots-server are signed already; the outer app seal authenticates it as a
# nested resource. A release identity may be supplied with TRADE_CODE_SIGN_IDENTITY; local builds use
# an explicit ad-hoc signature.
if [ "$CODE_SIGN_IDENTITY" = "-" ]; then
  codesign --force --sign - --identifier com.local.tradeordersystem --timestamp=none "$STAGING_APP"
else
  codesign --force --options runtime --timestamp --sign "$CODE_SIGN_IDENTITY" --identifier com.local.tradeordersystem "$STAGING_APP"
fi
codesign --verify --deep --strict --verbose=2 "$STAGING_APP"

if [ "$CODE_SIGN_IDENTITY" != "-" ]; then
  codesign --verify --deep --strict --verbose=2 "$STAGING_APP"
  if [ "${TRADE_SKIP_GATEKEEPER:-0}" != "1" ]; then
    spctl --assess --type execute --verbose=2 "$STAGING_APP"
  fi
fi

node "$ROOT/scripts/check-release.js" --app "$STAGING_APP"

rm -rf "$APP.new"
mv "$STAGING_APP" "$APP.new"
rm -rf "$APP"
mv "$APP.new" "$APP"

echo "Mac App 已构建并验证：$APP（V$APP_VERSION）"
