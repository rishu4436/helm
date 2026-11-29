#!/usr/bin/env bash
# G2 Agents + Ask HELM simulator flows (official Even Hub simulator). HELM-SIMULATED Binance account only. Automated, no human participants.
set -u; cd "$(dirname "$0")/.."
OUT=evidence/agents/simulator; mkdir -p $OUT; F=scripts/sim-flows-ux2; R=0
prep() { npx tsx scripts/sim-prep.ts "$@" 2>&1 | grep -v injected; }
run() { echo "== $1"; bash scripts/sim-ux2.sh $F/$1.json $OUT < /dev/null || R=1; }
pactl set-default-source speakers.monitor
prep defaults agents; sleep 40   # let the server-side worker prepare the opportunity
run 09-agents
run 10-ask-helm
pactl set-default-source mic
exit $R
