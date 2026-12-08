#!/usr/bin/env bash
# Creates the STT venv OUTSIDE the repo (default /workspace/helm-stt/venv) and pre-downloads the model (public, MIT).
set -euo pipefail
V="${HELM_STT_VENV:-${XDG_CACHE_HOME:-$HOME/.cache}/helm/stt-venv}"
python3 -m venv "$V"
"$V/bin/pip" install -q -r "$(dirname "$0")/requirements.txt"
"$V/bin/python" -c 'import os; from faster_whisper import WhisperModel; WhisperModel(os.getenv("HELM_STT_MODEL", "base"), device="cpu", compute_type="float32")'
echo "ok: $V"
