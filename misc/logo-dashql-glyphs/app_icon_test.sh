#!/usr/bin/env bash
set -euo pipefail

ICON="${1:?icon}"
EXPECTED_NAME="${2:?expected filename}"
[[ "${ICON##*/}" == "${EXPECTED_NAME}" ]]

ICONSET="${TEST_TMPDIR}/selected.iconset"
/usr/bin/iconutil --convert iconset "${ICON}" --output "${ICONSET}"
# Both icon variants must retain the sizes that macOS uses, including Retina displays.
for size in 16 32 128 256 512; do
    for scale in 1 2; do
        suffix=""
        if [[ "${scale}" == 2 ]]; then suffix="@2x"; fi
        dimensions="$(/usr/bin/sips -g pixelWidth -g pixelHeight "${ICONSET}/icon_${size}x${size}${suffix}.png")"
        [[ "${dimensions}" == *"pixelWidth: $((size * scale))"* ]]
        [[ "${dimensions}" == *"pixelHeight: $((size * scale))"* ]]
    done
done
