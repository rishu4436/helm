#!/usr/bin/env bash
# Run one UX 2.0 simulator flow from a fresh app launch: restart the official simulator, tap the splash, then drive the flow.
# Usage: scripts/sim-ux2.sh <flow.json> <outdir>   (needs the glasses dev server on :5173 and the local API on :4000)
set -u
pkill -f "evenhub-simulator" ; sleep 1
(cd "$(dirname "$0")/../apps/glasses" && DISPLAY=${SIM_DISPLAY:-:1} setsid nohup npx evenhub-simulator --no-glow --automation-port 9898 http://localhost:5173 > /tmp/sim.log 2>&1 &)
for i in $(seq 60); do curl -sf localhost:9898/api/console 2>/dev/null | grep -q APP_READY && break; sleep 1; done
sleep 1
python3 "$(dirname "$0")/sim-ux2.py" "$1" "$2"
