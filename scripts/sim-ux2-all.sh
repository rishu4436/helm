#!/usr/bin/env bash
# All eight UX 2.0 simulator flows, from fresh launches, HELM-simulated accounts only (nothing reaches an exchange).
# Automated run — no human participants. Output: evidence/ux-v2/simulator/
set -u; cd "$(dirname "$0")/.."
OUT=evidence/ux-v2/simulator; mkdir -p $OUT; F=scripts/sim-flows-ux2; R=0
prep() { npx tsx scripts/sim-prep.ts "$@" 2>&1 | grep -v injected; }
run() { echo "== $1"; bash scripts/sim-ux2.sh $F/$1.json $OUT | cut -c1-160 || R=1; }
pactl set-default-source speakers.monitor
prep defaults reset-marks flat-sim unprotected-sim
run 02-glance-portfolio; run 03-markets; run 04-trade-gestures-cancel; run 05-trade-gestures-confirm; run 06-protect-then-close
prep unprotected-sim reset-marks
run 08-activity-receipts; run 07-voice
prep reset-onboarding
run 01-new-user-onboarding
prep defaults flat-sim
pactl set-default-source mic
exit $R
