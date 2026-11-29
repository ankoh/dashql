#!/usr/bin/env bash
set -euo pipefail

STAGE="${TEST_TMPDIR}/icons"
mkdir -p "${STAGE}"
/usr/bin/tar -xf "${1:?icon archive}" -C "${STAGE}"
[[ -s "${STAGE}/Assets.car" ]]
for key in CFBundleIcons 'CFBundleIcons~ipad'; do
    [[ "$(/usr/libexec/PlistBuddy -c "Print :${key}:CFBundlePrimaryIcon:CFBundleIconName" "${STAGE}/icons.plist")" == AppIcon ]]
done
for key in CFBundleIcons 'CFBundleIcons~ipad'; do
    files="$(/usr/libexec/PlistBuddy -c "Print :${key}:CFBundlePrimaryIcon:CFBundleIconFiles" "${STAGE}/icons.plist")"
    [[ "${files}" == *AppIcon* ]]
done
[[ -s "${STAGE}/AppIcon60x60@2x.png" ]]
[[ -s "${STAGE}/AppIcon76x76@2x~ipad.png" ]]

# Exercise the same plist merge as ios_sim.sh; it must preserve the app's existing bundle identifier.
/usr/bin/plutil -create xml1 "${STAGE}/Info.plist"
/usr/libexec/PlistBuddy -c 'Add :CFBundleIdentifier string app.dashql' "${STAGE}/Info.plist"
/usr/libexec/PlistBuddy -c "Merge ${STAGE}/icons.plist" "${STAGE}/Info.plist"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${STAGE}/Info.plist")" == app.dashql ]]
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIcons:CFBundlePrimaryIcon:CFBundleIconName' "${STAGE}/Info.plist")" == AppIcon ]]
