#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -f .env ]]; then
  printf '%s\n' 'Copy .env.example to .env and set HELM_CREDENTIAL_KEY and HELM_SESSION_SECRET. Use openssl rand -base64 32 for each.'
  exit 2
fi
command -v pnpm >/dev/null
docker compose version >/dev/null
pnpm install --frozen-lockfile

# Wait for PostgreSQL and the real multilingual speech service before starting the API.
docker compose --profile stt up -d --build --wait db stt
docker compose run --rm migrate
docker compose up -d --build --wait api worker companion

glasses_pid=''
simulator_pid=''
cleanup() {
  [[ -z "$glasses_pid" ]] || kill "$glasses_pid" 2>/dev/null || true
  [[ -z "$simulator_pid" ]] || kill "$simulator_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

pnpm --filter @helm/glasses dev --host 127.0.0.1 --strictPort &
glasses_pid=$!
for _ in {1..45}; do
  if curl -fsS --max-time 1 http://127.0.0.1:5173/ >/dev/null; then break; fi
  if ! kill -0 "$glasses_pid" 2>/dev/null; then wait "$glasses_pid"; exit 1; fi
  sleep 1
done
curl -fsS --max-time 2 http://127.0.0.1:5173/ >/dev/null
curl -fsS --max-time 5 http://localhost:4000/health >/dev/null

printf '%s\n' 'Companion http://localhost:3000/ask' 'Pair the simulator from Devices, then hold its touchpad control and speak.'
pnpm --filter @helm/glasses exec evenhub-simulator --automation-port 9898 http://127.0.0.1:5173/ &
simulator_pid=$!
wait "$simulator_pid"
