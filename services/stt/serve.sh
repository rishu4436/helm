#!/usr/bin/env bash
set -euo pipefail
venv="${HELM_STT_VENV:-${XDG_CACHE_HOME:-$HOME/.cache}/helm/stt-venv}"
exec "$venv/bin/python" "$(dirname "$0")/server.py"
