#!/usr/bin/env bash
set -euo pipefail

SOURCE="${1:?source iconset}"
OUTPUT="${2:?output ICNS}"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/dashql-icon.XXXXXX")"
trap 'rm -rf "${STAGE}"' EXIT
mkdir "${STAGE}/app.iconset"

for png in "${SOURCE}"/*.png; do
    name="${png##*/}"
    size="${name#icon_}"
    size="${size%%x*}"
    if [[ "${name}" == *@2x.png ]]; then size=$((size * 2)); fi
    # Some design exports round a pixel outward; normalize copies, never the source artwork.
    /usr/bin/sips --resampleHeightWidth "${size}" "${size}" "${png}" \
        --out "${STAGE}/app.iconset/${name}" >/dev/null
done
/usr/bin/iconutil --convert icns "${STAGE}/app.iconset" --output "${OUTPUT}"
