#!/usr/bin/env bash
# Builds the Quran app, runs its tests in a simulator and takes screenshots.
# Needs macOS with Xcode 26. No signing, no secrets. Network is used only by the
# app at runtime for audio; the build and tests work offline.
set -euo pipefail

cd "$(dirname "$0")/.."
out="$PWD/build"
rm -rf "$out"
mkdir -p "$out/artifacts"

# The newest available simulator of a family.
pick() {
  xcrun simctl list devices available -j | python3 -c '
import json, re, sys
family = sys.argv[1]
runtimes = json.load(sys.stdin)["devices"]
def version(name):
    return [int(n) for n in re.findall(r"\d+", name.rsplit(".", 1)[-1])]
for runtime in sorted((r for r in runtimes if ".iOS-" in r), key=version, reverse=True):
    for device in runtimes[runtime]:
        if device["name"].startswith(family):
            print(device["udid"])
            sys.exit(0)
sys.exit("No available %s simulator" % family)
' "$1"
}

iphone="$(pick iPhone)"
ipad="$(pick iPad)"

xcodebuild test \
  -project Quran.xcodeproj \
  -scheme Quran \
  -destination "id=$iphone" \
  -derivedDataPath "$out/DerivedData" \
  -resultBundlePath "$out/artifacts/Tests.xcresult" \
  2>&1 | tee "$out/artifacts/xcodebuild.log"

# A release build for real devices catches what the simulator build does not.
xcodebuild build \
  -project Quran.xcodeproj \
  -scheme Quran \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$out/DerivedData" \
  CODE_SIGNING_ALLOWED=NO \
  2>&1 | tee "$out/artifacts/release-build.log"

app="$out/DerivedData/Build/Products/Debug-iphonesimulator/Quran.app"
for pair in "iphone:$iphone" "ipad:$ipad"; do
  name="${pair%%:*}"
  udid="${pair#*:}"
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" -b
  xcrun simctl uninstall "$udid" uk.tyrerescue.quran 2>/dev/null || true
  xcrun simctl install "$udid" "$app"
  xcrun simctl launch --terminate-running-process "$udid" uk.tyrerescue.quran
  sleep 6
  xcrun simctl io "$udid" screenshot "$out/artifacts/$name-home.png"
done

(cd "$out/artifacts" && zip -qry Tests.xcresult.zip Tests.xcresult && rm -rf Tests.xcresult)
echo "Done. Results in $out/artifacts"
