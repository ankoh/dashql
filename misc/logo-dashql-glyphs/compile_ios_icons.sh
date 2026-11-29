#!/usr/bin/env bash
set -euo pipefail

CATALOG="${1:?asset catalog}"
OUTPUT="${2:?output archive}"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dashql-ios-icons.XXXXXX")"
trap 'rm -rf "${STAGE}"' EXIT
/usr/bin/xcrun actool "${CATALOG}" --compile "${STAGE}" --platform iphonesimulator \
    --minimum-deployment-target 27.0 --target-device iphone --target-device ipad \
    --app-icon AppIcon --output-partial-info-plist "${STAGE}/icons.plist"
/usr/bin/tar -cf "${OUTPUT}" -C "${STAGE}" .
