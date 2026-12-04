#!/usr/bin/env bash
# Builds SlipVault, runs its tests in a simulator and takes screenshots.
# Needs macOS with Xcode 26. No signing, no network, no secrets.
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
  -project SlipVault.xcodeproj \
  -scheme SlipVault \
  -destination "id=$iphone" \
  -derivedDataPath "$out/DerivedData" \
  -resultBundlePath "$out/artifacts/Tests.xcresult" \
  2>&1 | tee "$out/artifacts/xcodebuild.log"

# A release build for real devices catches what the simulator build does not.
xcodebuild build \
  -project SlipVault.xcodeproj \
  -scheme SlipVault \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$out/DerivedData" \
  CODE_SIGNING_ALLOWED=NO \
  2>&1 | tee "$out/artifacts/release-build.log"

app="$out/DerivedData/Build/Products/Debug-iphonesimulator/SlipVault.app"
for pair in "iphone:$iphone" "ipad:$ipad"; do
  name="${pair%%:*}"
  udid="${pair#*:}"
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" -b
  xcrun simctl uninstall "$udid" uk.tyrerescue.slipvault 2>/dev/null || true
  xcrun simctl install "$udid" "$app"
  # -uiPreview stands in for the server: no account, no request.
  for tab in home transactions scan settings; do
    xcrun simctl launch --terminate-running-process "$udid" uk.tyrerescue.slipvault -uiPreview signedIn -initialTab "$tab"
    sleep 4
    xcrun simctl io "$udid" screenshot "$out/artifacts/$name-$tab.png"
  done
  # Made-up transactions: the list, one transaction and the review form.
  for mode in list detail review; do
    xcrun simctl launch --terminate-running-process "$udid" uk.tyrerescue.slipvault -uiPreview signedIn -sampleData "$mode"
    # The app waits two seconds before it moves, as a person would tap.
    sleep 7
    xcrun simctl io "$udid" screenshot "$out/artifacts/$name-sample-$mode.png"
  done
  for screen in signedOut register forgot verify; do
    xcrun simctl launch --terminate-running-process "$udid" uk.tyrerescue.slipvault -uiPreview "$screen"
    sleep 4
    xcrun simctl io "$udid" screenshot "$out/artifacts/$name-account-$screen.png"
  done
done

(cd "$out/artifacts" && zip -qry Tests.xcresult.zip Tests.xcresult && rm -rf Tests.xcresult)
echo "Done. Results in $out/artifacts"
