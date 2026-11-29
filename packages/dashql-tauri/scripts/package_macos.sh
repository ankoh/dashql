#!/usr/bin/env bash
# The macOS package of the Tauri host (docs/wip/tauri_migration.md, phase 2, packaging), universal:
#
#   bazel run //packages/dashql-tauri:mac_package    # dist/tauri
#
# - DashQL.app: the binary of both architectures (lipo in BUILD.bazel), the Info.plist with the version (DashQLVersion,
#   src/system.rs) and the scheme `dashql`, the renderer, the icon, the `dashql` command of the agents. A version of the
#   channel dev is DashQL Dev.app instead (src/edition.rs): the bundle `app.dashql.dev`, the scheme `dashql-dev` and the
#   DEV-badged icon, an app of its own beside DashQL.
# - Signed with the Developer ID of CSC_NAME and notarized with APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER,
#   as the Electron package (docs/misc/build_signing.md). Without CSC_NAME it is signed ad hoc and not notarized.
# - DashQL-<version>-universal.dmg to download, .zip for Squirrel.Mac (the handoff from Electron, phase 3) and
#   .app.tar.gz for the updater of the Tauri host.
# - With MACOS_UPDATE_SIGNING_KEY and MACOS_UPDATE_SIGNING_SECRET (signing/lib.rs) also the .app.tar.gz.sig
#   and latest.json, the feed of the channel of the version for src/updates.rs.
set -euo pipefail

RUNFILES_ROOT="${RUNFILES_DIR:-$0.runfiles}"
WORKSPACE_ROOT="${RUNFILES_ROOT}/_main"
USAGE="usage: package_macos.sh <universal app> <rlocation of version.env> <universal dashql> <sign_update> <icon> <icon of dev>"
APP_BINARY="${1:?${USAGE}}"
VERSION_ENV="${RUNFILES_ROOT}/${2:?${USAGE}}"
DASHQL_CLI="${3:?${USAGE}}"
SIGN_UPDATE="${4:?${USAGE}}"
ICON_MAIN="${5:?${USAGE}}"
ICON_DEV="${6:?${USAGE}}"
# The entry of the feed, FEED_TARGET of src/updates.rs
FEED_TARGET="darwin-universal"

VERSION="$(awk -F= '$1=="DASHQL_VERSION_TEXT"{print $2}' "${VERSION_ENV}")"
if [[ -z "${VERSION}" ]]; then
    echo "no DASHQL_VERSION_TEXT in ${VERSION_ENV}" >&2
    exit 1
fi
# CFBundleShortVersionString takes up to three numbers, the full version is DashQLVersion
SHORT_VERSION="${VERSION%%-*}"
# The channel is the first prerelease identifier, none is stable (bazel/versioning.bzl, src/updates.rs)
if [[ "${VERSION}" != *-* ]]; then
    CHANNEL="stable"
else
    PRERELEASE="${VERSION#*-}"
    CHANNEL="${PRERELEASE%%.*}"
fi
# The edition of the channel, src/edition.rs
if [[ "${CHANNEL}" == "dev" ]]; then
    APP_NAME="DashQL Dev"
    BUNDLE_ID="app.dashql.dev"
    URL_SCHEME="dashql-dev"
    ICON="${ICON_DEV}"
else
    APP_NAME="DashQL"
    BUNDLE_ID="app.dashql"
    URL_SCHEME="dashql"
    ICON="${ICON_MAIN}"
fi
NAME="DashQL-${VERSION}-universal"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dashql-tauri-package.XXXXXX")"
trap 'chmod -R u+w "${STAGE}" 2>/dev/null || true; rm -rf "${STAGE}"' EXIT
APP="${STAGE}/${APP_NAME}.app"
mkdir -p "${APP}/Contents/MacOS" "${APP}/Contents/Resources/bin"
cp "${APP_BINARY}" "${APP}/Contents/MacOS/DashQL"
# The runfiles are symlinks, the bundle holds the files
cp -RL "${WORKSPACE_ROOT}/packages/dashql-app/native_deploy" "${APP}/Contents/Resources/renderer"
cp "${ICON}" "${APP}/Contents/Resources/icon.icns"
cp "${WORKSPACE_ROOT}/NOTICE" "${APP}/Contents/Resources/NOTICE"
cp "${DASHQL_CLI}" "${APP}/Contents/Resources/bin/dashql"
chmod -R u+w "${APP}"
chmod 755 "${APP}/Contents/MacOS/DashQL" "${APP}/Contents/Resources/bin/dashql"
printf 'APPL????' > "${APP}/Contents/PkgInfo"
cat > "${APP}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>${APP_NAME}</string>
    <key>CFBundleExecutable</key>
    <string>DashQL</string>
    <key>CFBundleIconFile</key>
    <string>icon.icns</string>
    <key>CFBundleIdentifier</key>
    <string>${BUNDLE_ID}</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>${APP_NAME}</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${SHORT_VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${VERSION}</string>
    <key>DashQLVersion</key>
    <string>${VERSION}</string>
    <key>CFBundleURLTypes</key>
    <array>
        <dict>
            <key>CFBundleURLName</key>
            <string>${BUNDLE_ID}</string>
            <key>CFBundleURLSchemes</key>
            <array>
                <string>${URL_SCHEME}</string>
            </array>
        </dict>
    </array>
    <key>LSApplicationCategoryType</key>
    <string>public.app-category.developer-tools</string>
    <key>LSMinimumSystemVersion</key>
    <string>26.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <true/>
</dict>
</plist>
PLIST
plutil -lint "${APP}/Contents/Info.plist" >/dev/null

# The inner binaries first, then the bundle. The hardened runtime needs no entitlements: WebKit compiles the engine in
# its own processes, and the app is not sandboxed
if [[ -n "${CSC_NAME:-}" ]]; then
    SIGN=(codesign --force --timestamp --options runtime --sign "${CSC_NAME}")
else
    echo "CSC_NAME is not set: signed ad hoc, not notarized" >&2
    SIGN=(codesign --force --options runtime --sign -)
fi
"${SIGN[@]}" "${APP}/Contents/Resources/bin/dashql"
"${SIGN[@]}" "${APP}"
codesign --verify --strict --deep "${APP}"

if [[ -n "${CSC_NAME:-}" ]]; then
    : "${APPLE_API_KEY:?a signed package is notarized, APPLE_API_KEY is not set}"
    : "${APPLE_API_KEY_ID:?APPLE_API_KEY_ID is not set}"
    : "${APPLE_API_ISSUER:?APPLE_API_ISSUER is not set}"
    ditto -c -k --keepParent "${APP}" "${STAGE}/notarize.zip"
    xcrun notarytool submit "${STAGE}/notarize.zip" --key "${APPLE_API_KEY}" --key-id "${APPLE_API_KEY_ID}" \
        --issuer "${APPLE_API_ISSUER}" --wait
    xcrun stapler staple "${APP}"
    rm "${STAGE}/notarize.zip"
fi

OUTPUT="${BUILD_WORKSPACE_DIRECTORY:-$PWD}/dist/tauri"
rm -rf "${OUTPUT}"
mkdir -p "${OUTPUT}"
# The updater extracts the archive and drops its first folder, DashQL.app (tauri-plugin-updater)
COPYFILE_DISABLE=1 tar -czf "${OUTPUT}/${NAME}.app.tar.gz" -C "${STAGE}" "${APP_NAME}.app"
ditto -c -k --sequesterRsrc --keepParent "${APP}" "${OUTPUT}/${NAME}.zip"
mkdir "${STAGE}/dmg"
cp -R "${APP}" "${STAGE}/dmg/${APP_NAME}.app"
ln -s /Applications "${STAGE}/dmg/Applications"
hdiutil create -quiet -volname "${APP_NAME}" -srcfolder "${STAGE}/dmg" -ov -format UDZO "${OUTPUT}/${NAME}.dmg"
if [[ -n "${CSC_NAME:-}" ]]; then
    codesign --force --timestamp --sign "${CSC_NAME}" "${OUTPUT}/${NAME}.dmg"
fi
cp -R "${APP}" "${OUTPUT}/${APP_NAME}.app"

if [[ -n "${MACOS_UPDATE_SIGNING_KEY:-}" ]]; then
    "${SIGN_UPDATE}" sign "${OUTPUT}/${NAME}.app.tar.gz"
    # The archives of a release sit in releases/<version>/ of get.dashql.app, the feed in
    # channels/<channel>/macos/latest.json (src/updates.rs). //tools/pack publishes both and sets the URL again
    cat > "${OUTPUT}/latest.json" <<JSON
{
  "version": "${VERSION}",
  "pub_date": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "platforms": {
    "${FEED_TARGET}": {
      "url": "https://get.dashql.app/releases/${VERSION}/${NAME}.app.tar.gz",
      "signature": "$(cat "${OUTPUT}/${NAME}.app.tar.gz.sig")"
    }
  }
}
JSON
else
    echo "MACOS_UPDATE_SIGNING_KEY is not set: no signature and no feed for the updater" >&2
fi
echo "${OUTPUT} (${APP_NAME} ${VERSION}, universal, channel ${CHANNEL})"
