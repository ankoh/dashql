#!/usr/bin/env bash
set -euo pipefail

# The regular and the DEV icon must retain the sizes that macOS uses, including Retina displays.
(( $# > 0 ))
for ICON in "$@"; do
    ICONSET="${TEST_TMPDIR}/$(basename "${ICON}" .icns).iconset"
    /usr/bin/iconutil --convert iconset "${ICON}" --output "${ICONSET}"
    for size in 16 32 128 256 512; do
        for scale in 1 2; do
            suffix=""
            if [[ "${scale}" == 2 ]]; then suffix="@2x"; fi
            dimensions="$(/usr/bin/sips -g pixelWidth -g pixelHeight "${ICONSET}/icon_${size}x${size}${suffix}.png")"
            [[ "${dimensions}" == *"pixelWidth: $((size * scale))"* ]]
            [[ "${dimensions}" == *"pixelHeight: $((size * scale))"* ]]
        done
    done
done
