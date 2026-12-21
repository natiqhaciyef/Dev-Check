#!/bin/bash
# Builds "DevCheck.app" (Dock + menu-bar app with the global ⌃⌘D hotkey).
#   ./build.sh            → desktop/macos/build/DevCheck.app
#   ./build.sh --install  → also puts it in ~/Applications and an alias on the Desktop
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP_HOME="$(cd "$HERE/../.." && pwd)"          # devcheck/app
BUILD="$HERE/build"
APP="$BUILD/DevCheck.app"
STAMP="$(date +%s)"
mkdir -p "$BUILD/old"

# Some Command Line Tools releases ship a duplicate Swift module map that breaks every build;
# hide the duplicate through a compiler file overlay instead of touching system files.
FLAGS=()
if [ -f /Library/Developer/CommandLineTools/usr/include/swift/bridging.modulemap ] && [ -f /Library/Developer/CommandLineTools/usr/include/swift/module.modulemap ]; then
  : > "$BUILD/empty.modulemap"
  cat > "$BUILD/overlay.yaml" <<YAML
{ "version": 0, "case-sensitive": "false", "roots": [ { "type": "file", "name": "/Library/Developer/CommandLineTools/usr/include/swift/bridging.modulemap", "external-contents": "$BUILD/empty.modulemap" } ] }
YAML
  FLAGS=(-vfsoverlay "$BUILD/overlay.yaml" -Xcc -ivfsoverlay -Xcc "$BUILD/overlay.yaml")
fi

echo "• Rendering icon"
swiftc ${FLAGS[@]+"${FLAGS[@]}"} -O "$HERE/render-icon.swift" -o "$BUILD/render-icon"
mkdir -p "$APP_HOME/desktop/macos/build"
"$BUILD/render-icon" "$APP_HOME" >/dev/null
iconutil -c icns "$BUILD/AppIcon.iconset" -o "$BUILD/AppIcon.icns"

echo "• Compiling app"
swiftc ${FLAGS[@]+"${FLAGS[@]}"} -O -swift-version 5 -target "$(uname -m)-apple-macos12.0" \
  -framework AppKit -framework Carbon -framework Vision -framework WebKit \
  "$HERE/DevCheck.swift" -o "$BUILD/DevCheck"

echo "• Assembling bundle"
TMP="$BUILD/DevCheck-$STAMP.app"
mkdir -p "$TMP/Contents/MacOS" "$TMP/Contents/Resources"
cp "$BUILD/DevCheck" "$TMP/Contents/MacOS/DevCheck"
cp "$BUILD/AppIcon.icns" "$TMP/Contents/Resources/AppIcon.icns"
NODE="$(command -v node || true)"
cat > "$TMP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>DevCheck</string>
  <key>CFBundleDisplayName</key><string>DevCheck</string>
  <key>CFBundleIdentifier</key><string>local.devcheck.app</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>DevCheck</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>DCHome</key><string>$APP_HOME</string>
  <key>DCNode</key><string>$NODE</string>
</dict></plist>
PLIST
codesign --force --deep -s - "$TMP" >/dev/null 2>&1 || true
# keep the previous build in build/old instead of deleting it
[ -d "$APP" ] && mv "$APP" "$BUILD/old/DevCheck-$STAMP.app"
mv "$TMP" "$APP"
echo "✓ Built: $APP"

if [ "${1:-}" = "--install" ]; then
  mkdir -p "$HOME/Applications" "$BUILD/old/installed"
  [ -d "$HOME/Applications/DevCheck.app" ] && mv "$HOME/Applications/DevCheck.app" "$BUILD/old/installed/DevCheck-$STAMP.app"
  cp -R "$APP" "$HOME/Applications/"
  echo "✓ Installed: ~/Applications/DevCheck.app"
  if [ ! -e "$HOME/Desktop/DevCheck" ]; then
    osascript -e "tell application \"Finder\" to make alias file to POSIX file \"$HOME/Applications/DevCheck.app\" at POSIX file \"$HOME/Desktop\"" \
      -e "tell application \"Finder\" to set name of result to \"DevCheck\"" >/dev/null 2>&1 \
      && echo "✓ Desktop alias: ~/Desktop/DevCheck" || echo "  (could not create the Desktop alias — drag the app there yourself)"
  fi
fi
