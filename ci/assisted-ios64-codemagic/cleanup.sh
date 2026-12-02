#!/bin/bash
set -euo pipefail
# Only task-owned metadata, public certificate/profile copies, and build logs.
test -n "${ASSISTED_CI_TEMP:-}" && test -d "$ASSISTED_CI_TEMP"
rm -rf -- "$ASSISTED_CI_TEMP/assisted-ios64-signing" "$ASSISTED_CI_TEMP/assisted-ios64-work"
echo 'Temporary task metadata and build logs removed; stored signing identities unchanged.'
