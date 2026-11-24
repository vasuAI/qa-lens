#!/bin/sh
# Builds the FoodGo iOS demo for the simulator without an Xcode project and zips it for upload.
# Output: storage/demo/FoodGoDemo-simulator.zip
set -e
cd "$(dirname "$0")/../.."
OUT=storage/demo
APP=$OUT/FoodGoDemo.app
rm -rf "$APP" && mkdir -p "$APP"
xcrun -sdk iphonesimulator swiftc -parse-as-library -target arm64-apple-ios17.0-simulator -O \
  demo/ios/FoodGoDemo.swift -o "$APP/FoodGoDemo"
cat > "$APP/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.qalens.foodgodemo</string>
  <key>CFBundleExecutable</key><string>FoodGoDemo</string>
  <key>CFBundleName</key><string>FoodGo</string>
  <key>CFBundleDisplayName</key><string>FoodGo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
  <key>MinimumOSVersion</key><string>17.0</string>
  <key>UIDeviceFamily</key><array><integer>1</integer></array>
  <key>UILaunchScreen</key><dict/>
</dict></plist>
PLIST
codesign --force --sign - "$APP" >/dev/null
rm -f "$OUT/FoodGoDemo-simulator.zip"
ditto -c -k --keepParent "$APP" "$OUT/FoodGoDemo-simulator.zip"
echo "Built $OUT/FoodGoDemo-simulator.zip"
