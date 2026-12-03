#!/bin/bash
set -euo pipefail
umask 077
test -z "${CM_API_TOKEN:-}" && test -z "${APP_STORE_CONNECT_PRIVATE_KEY:-}" && test -z "${APP_STORE_CONNECT_API_KEY:-}" && test -z "${APP_STORE_CONNECT_KEY_IDENTIFIER:-}" && test -z "${APP_STORE_CONNECT_ISSUER_ID:-}"
ci_dir="$CM_BUILD_DIR/$ASSISTED_CI_DIR"
signing="$ASSISTED_CI_TEMP/assisted-ios66-signing"
work="$ASSISTED_CI_TEMP/assisted-ios66-work"
output="$ASSISTED_CI_TEMP/assisted-ios66-output"
test ! -e "$work" && test ! -e "$output"
mkdir -m 700 "$work" "$output"
trap 'bash "$ci_dir/cleanup.sh"' EXIT
# The native project is generated inside the staged frozen app folder.
cd "$CM_BUILD_DIR/$ASSISTED_APP_DIR"

# The provider has already installed the explicitly named stored identity.
python3 "$ci_dir/prepare-signing.py"
project="$(python3 -c 'import glob; p=glob.glob("ios/*.xcodeproj"); assert len(p)==1; print(p[0])')"
xcode-project use-profiles --project "$project"
ruby "$ci_dir/configure-signing.rb"
workspace="$(python3 -c 'import json,os; print(json.load(open(os.path.join(os.environ["ASSISTED_CI_TEMP"],"assisted-ios66-signing/xcode-target.json")))["workspace"])')"
scheme="$(python3 -c 'import json,os; print(json.load(open(os.path.join(os.environ["ASSISTED_CI_TEMP"],"assisted-ios66-signing/xcode-target.json")))["scheme"])')"

run_logged() {
  local stage="$1"; shift
  if "$@" > "$work/$stage.log" 2>&1; then
    echo "$stage completed."
  else
    # Public log contains bounded compiler diagnostics with credentials/tokens scrubbed.
    python3 "$ci_dir/sanitize-failure.py" "$stage" "$work/$stage.log"
    return 1
  fi
}

run_logged archive xcodebuild -workspace "$workspace" -scheme "$scheme" -configuration Release -destination 'generic/platform=iOS' -archivePath "$work/AssistedChat.xcarchive" -derivedDataPath "$work/DerivedData" -resultBundlePath "$work/ArchiveResult.xcresult" archive

python3 - <<'PY'
import json, os, plistlib
from pathlib import Path
t = Path(os.environ['ASSISTED_CI_TEMP'])
m = json.loads((t / 'assisted-ios66-signing/metadata.json').read_text())
options = {'method': 'app-store-connect', 'destination': 'export', 'signingStyle': 'manual', 'teamID': m['team'], 'signingCertificate': m['certificateSha1'], 'provisioningProfiles': {m['bundle']: m['uuid']}, 'manageAppVersionAndBuildNumber': False, 'stripSwiftSymbols': True, 'uploadSymbols': False}
(t / 'assisted-ios66-work/ExportOptions.plist').write_bytes(plistlib.dumps(options))
PY
run_logged export xcodebuild -exportArchive -archivePath "$work/AssistedChat.xcarchive" -exportPath "$work/export" -exportOptionsPlist "$work/ExportOptions.plist"
python3 "$ci_dir/verify-ipa.py"
echo 'The signed IPA is verified and ready for the following Codemagic App Store Connect publishing step.'
