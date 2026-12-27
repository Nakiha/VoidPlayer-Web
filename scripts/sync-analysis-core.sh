#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/prepare-analysis-core.mjs" "${ANALYSIS_CORE_DIR:-${1:-}}"
