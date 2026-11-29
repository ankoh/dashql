#!/usr/bin/env bash
# The Tauri host in the iOS simulator (docs/wip/tauri_migration.md, phase 5):
#
#   bazel run //packages/dashql-tauri:run_ios_sim                 # the app in the simulator, its output here
#   bazel test //packages/dashql-tauri:ios_sim_smoke_test         # the page reports ready in the simulator
#
# ios_sim.sh <binary> <renderer> <icons> [--smoke-test] [arguments of the app]
#
# The script assembles DashQL.app (the binary, the renderer, an Info.plist), signs it ad hoc, installs it and launches
# it with the console of the app attached: the app prints to stdout as on macOS (main.rs calls `run`, not tauri's
# `start_app`). DASHQL_IOS_SIMULATOR picks the simulator by UDID or name; without it the booted iPhone (the script
# asks when several are booted), else the iPhone of the newest runtime, booted here. Apps of the simulator share the
# loopback of the Mac: the macOS app and the tests that run it hold port 47823 as well.
set -euo pipefail

USAGE="usage: ios_sim.sh <binary> <renderer> <icons> [--smoke-test] [arguments of the app]"
BINARY="${1:?${USAGE}}"
RENDERER="${2:?${USAGE}}"
ICONS="${3:?${USAGE}}"
shift 3
SMOKE=0
if [[ "${1:-}" == "--smoke-test" ]]; then SMOKE=1; fi
# --smoke-reloads=<n>: the app loads the page n times more, a report each (src/smoke.rs)
RELOADS=0
for arg in "$@"; do
    if [[ "${arg}" == --smoke-reloads=* ]]; then RELOADS="${arg#--smoke-reloads=}"; fi
done
BUNDLE_ID="app.dashql"
# The deployment target of the iOS builds (--ios_minimum_os of .bazelrc), the simulator needs a runtime as new
MINIMUM_OS="27.0"
# The smoke test fails without a report after this many seconds
SMOKE_TIMEOUT=180

# The simulator: by DASHQL_IOS_SIMULATOR, the booted iPhone, or the iPhone of the newest runtime
pick_device() {
    local devices
    devices="$(xcrun simctl list devices available)"
    if [[ -n "${DASHQL_IOS_SIMULATOR:-}" ]]; then
        awk -v want="${DASHQL_IOS_SIMULATOR}" '
            /^    / { line = $0; sub(/^ +/, "", line)
                      if (match(line, /\([0-9A-F-]{36}\)/)) { udid = substr(line, RSTART + 1, 36)
                      name = substr(line, 1, RSTART - 2); if (udid == want || name == want) { print udid; exit } } }' \
            <<<"${devices}"
        return
    fi
    local booted
    booted="$(awk '/^    .*iPhone.*\(Booted\)/ { if (match($0, /\([0-9A-F-]{36}\)/)) print substr($0, RSTART + 1, 36) }' <<<"${devices}")"
    # Of several booted iPhones the script can't tell which one is in front, it asks
    if [[ "$(grep -c . <<<"${booted}")" -gt 1 ]]; then
        echo "[ios_sim] several iPhones are booted, pick one with DASHQL_IOS_SIMULATOR=<udid or name>:" >&2
        grep '^    .*iPhone.*(Booted)' <<<"${devices}" >&2
        return
    fi
    if [[ -n "${booted}" ]]; then
        echo "${booted}"
        return
    fi
    # The runtimes are listed oldest first, the last iPhone of the last iOS runtime wins
    awk '/^-- iOS / { ios = 1; next } /^-- / { ios = 0; next }
         ios && /^    .*iPhone/ { if (match($0, /\([0-9A-F-]{36}\)/)) udid = substr($0, RSTART + 1, 36) }
         END { if (udid != "") print udid }' <<<"${devices}"
}

UDID="$(pick_device)"
if [[ -z "${UDID}" ]]; then
    echo "no simulator: set DASHQL_IOS_SIMULATOR to a UDID or name of 'xcrun simctl list devices available'" >&2
    exit 1
fi
RUNTIME="$(xcrun simctl list devices available | awk -v udid="${UDID}" '/^-- / { runtime = $0 } index($0, udid) { print runtime; exit }')"
NAME="$(xcrun simctl list devices available | awk -v udid="${UDID}" 'index($0, udid) { line = $0; sub(/^ +/, "", line); sub(/ \(.*/, "", line); print line; exit }')"
echo "[ios_sim] simulator ${NAME} (${UDID}) ${RUNTIME}" >&2
RUNTIME_VERSION="$(sed -E 's/^-- iOS ([0-9.]+) --.*/\1/' <<<"${RUNTIME}")"
if [[ "$(printf '%s\n%s\n' "${MINIMUM_OS}" "${RUNTIME_VERSION}" | sort -V | head -1)" != "${MINIMUM_OS}" ]]; then
    echo "[ios_sim] the app needs iOS ${MINIMUM_OS} or newer, the simulator runs ${RUNTIME_VERSION}" >&2
    exit 1
fi
if ! xcrun simctl list devices booted | grep -q "${UDID}"; then
    xcrun simctl boot "${UDID}"
fi
xcrun simctl bootstatus "${UDID}" -b >/dev/null
if [[ "${SMOKE}" == 0 ]]; then
    # The window of the simulator: Simulator.app up to Xcode 26, DeviceHub.app of Xcode 27 shows the simulators in its
    # place. The app runs without either
    if ! open -b com.apple.iphonesimulator --args -CurrentDeviceUDID "${UDID}" >/dev/null 2>&1 \
        && ! open -b com.apple.dt.Devices >/dev/null 2>&1; then
        echo "[ios_sim] no window of the simulator: Xcode has neither Simulator.app nor DeviceHub.app" >&2
    fi
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dashql-ios-sim.XXXXXX")"
LAUNCH_PID=""
cleanup() {
    if [[ -n "${LAUNCH_PID}" ]]; then kill "${LAUNCH_PID}" 2>/dev/null || true; fi
    chmod -R u+w "${STAGE}" 2>/dev/null || true
    rm -rf "${STAGE}"
}
trap cleanup EXIT

# The bundle of an iOS app is flat: the binary, the Info.plist and the resources side by side. The resource folder of
# Tauri is the bundle, the app finds the renderer in it (src/lib.rs)
APP="${STAGE}/DashQL.app"
mkdir -p "${APP}"
cp "${BINARY}" "${APP}/DashQL"
cp -RL "${RENDERER}" "${APP}/renderer"
# The files of Bazel are read only, simctl install copies the bundle and fails on them
chmod -R u+w "${APP}"
chmod 755 "${APP}/DashQL"
cat >"${APP}/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>DashQL</string>
    <key>CFBundleExecutable</key>
    <string>DashQL</string>
    <key>CFBundleIdentifier</key>
    <string>${BUNDLE_ID}</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>DashQL</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>0.0.0</string>
    <key>CFBundleVersion</key>
    <string>0.0.0</string>
    <key>CFBundleSupportedPlatforms</key>
    <array>
        <string>iPhoneSimulator</string>
    </array>
    <key>LSRequiresIPhoneOS</key>
    <true/>
    <key>MinimumOSVersion</key>
    <string>${MINIMUM_OS}</string>
    <key>UIDeviceFamily</key>
    <array>
        <integer>1</integer>
        <integer>2</integer>
    </array>
    <key>UILaunchScreen</key>
    <dict/>
</dict>
</plist>
PLIST
/usr/bin/tar -xf "${ICONS}" -C "${APP}"
/usr/libexec/PlistBuddy -c "Merge ${APP}/icons.plist" "${APP}/Info.plist"
rm "${APP}/icons.plist"
codesign --force --sign - --timestamp=none "${APP}" >/dev/null
xcrun simctl install "${UDID}" "${APP}"

if [[ "${SMOKE}" == 0 ]]; then
    echo "[ios_sim] launching ${BUNDLE_ID}, Ctrl-C stops it" >&2
    exec xcrun simctl launch --console-pty --terminate-running-process "${UDID}" "${BUNDLE_ID}" "$@"
fi

# The smoke test needs the port, the app on the Mac or a test of it may hold it. An app of an earlier run in the
# simulator holds it too, and is stopped here
xcrun simctl terminate "${UDID}" "${BUNDLE_ID}" 2>/dev/null || true
if [[ "${SMOKE}" == 1 ]] && HOLDER="$(/usr/sbin/lsof -nP -iTCP:47823 -sTCP:LISTEN -Fc 2>/dev/null | sed -n 's/^c//p' | head -1)" && [[ -n "${HOLDER}" ]]; then
    echo "[ios_sim] port 47823 is taken by ${HOLDER} on the Mac, quit it first" >&2
    exit 1
fi

# The smoke test: the app prints __DASHQL_STARTUP__ {json} with "passed" (src/smoke.rs), once per load. An iOS app may
# not leave its event loop, so the script stops it after the last report
OUTPUT="${STAGE}/output.log"
xcrun simctl launch --console-pty --terminate-running-process "${UDID}" "${BUNDLE_ID}" "$@" >"${OUTPUT}" 2>&1 &
LAUNCH_PID=$!
REPORTS=""
for ((second = 0; second < SMOKE_TIMEOUT * (RELOADS + 1); second++)); do
    REPORTS="$(grep -a '__DASHQL_STARTUP__ ' "${OUTPUT}" || true)"
    # An app that can't start shows why and stays (src/start_error.rs)
    if grep -a -q "DashQL can't start" "${OUTPUT}"; then break; fi
    if [[ "${REPORTS}" == *'"passed":false'* ]] || ! kill -0 "${LAUNCH_PID}" 2>/dev/null; then break; fi
    if [[ -n "${REPORTS}" && "$(wc -l <<<"${REPORTS}")" -gt "${RELOADS}" ]]; then break; fi
    sleep 1
done
# What the app showed, before it stops
if [[ -n "${TEST_UNDECLARED_OUTPUTS_DIR:-}" ]]; then
    xcrun simctl io "${UDID}" screenshot "${TEST_UNDECLARED_OUTPUTS_DIR}/ios_sim.png" >/dev/null 2>&1 || true
fi
xcrun simctl terminate "${UDID}" "${BUNDLE_ID}" 2>/dev/null || true
wait "${LAUNCH_PID}" 2>/dev/null || true
LAUNCH_PID=""
cat "${OUTPUT}"
COUNT=0
if [[ -n "${REPORTS}" ]]; then COUNT="$(wc -l <<<"${REPORTS}" | tr -d ' ')"; fi
if [[ "${REPORTS}" == *'"passed":false'* ]]; then
    echo "[ios_sim] the startup failed, load $((COUNT - 1))" >&2
    exit 1
fi
if [[ "${COUNT}" -le "${RELOADS}" ]]; then
    echo "[ios_sim] ${COUNT} of $((RELOADS + 1)) reports of the startup" >&2
    exit 1
fi
echo "[ios_sim] the page reported ready, ${COUNT} loads" >&2
