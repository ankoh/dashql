#!/usr/bin/env bash
# The Tauri host with a bundle of the renderer: run_tauri.sh <app> <renderer> [arguments of the app]
set -euo pipefail

APP="$1"
RENDERER="$(cd "$2" && pwd)"
shift 2
exec "${APP}" "--renderer=${RENDERER}" "$@"
