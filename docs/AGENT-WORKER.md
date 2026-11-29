# HELM Agent worker

The worker (`apps/api/src/agents/worker.ts`, class `AgentWorker`) is one multi-user process that evaluates every user's ACTIVE agents.

## Scheduling and concurrency
- Every tick (`HELM_AGENT_TICK_MS`, default 5 s) the worker claims up to `batch` (25) due agents (`nextRunAt <= now`, status ACTIVE)
  with `SELECT … FOR UPDATE SKIP LOCKED` and writes a lease (`leaseOwner`, `leaseUntil`, default 90 s).
  Two workers can run against one database; they never evaluate the same agent at the same time.
- Fairness: at most `HELM_AGENT_PER_USER` (3) agents per user per claim batch, so one user with many agents cannot starve others.
- `HELM_AGENT_CONCURRENCY` (4) evaluations run in parallel.
- Market data is shared: one candle fetch per venue/symbol/timeframe serves every agent that needs it (MarketDataService cache).
- Evaluation uses **completed candles only**; the evaluation key is the completed bar's open time, so a bar is processed once
  (DUPLICATE / OUT_OF_ORDER outcomes are recorded, never re-fired). Stale or gappy data → `STALE_DATA`, no trigger.
- Proposal creation is idempotent (dedupe key per agent + bar); notifications are unique per user+channel+dedupeKey.

## Crash recovery
A crashed worker's leases expire and are reclaimed on the next tick by any worker. Heartbeats (`WorkerHeartbeat`, every tick)
expose liveness. Tested: lease expiry reclaim, two-worker race (no double evaluation), restart resumes from persisted trigger state.

## Health and operations
| Endpoint | Meaning |
|---|---|
| `GET /health` | API + DB. |
| `GET /health/worker` | 200 when a worker heartbeat is < 60 s old and the kill switch is off; 503 otherwise. |
| `GET /v1/agents/worker/health` | Detailed: workers, modes, versions, heartbeat ages, stats, kill-switch state, plain-language note. |
| Worker process `GET /health` (port `WORKER_HEALTH_PORT`, default 4100) | Standalone worker liveness for Docker/systemd. |
| `POST /v1/admin/agents/kill-switch` (header `x-helm-admin-token: $HELM_ADMIN_TOKEN`, ≥ 24 chars) | Operator emergency stop for all evaluation; existing orders untouched. Disabled unless the token is set. |

Agent Studio shows "Monitoring online/offline" from the same health data; when no fresh heartbeat exists the UI says agents are **not** being evaluated.

## Deployment modes
- **A — inline (free tier):** `HELM_AGENT_WORKER=inline` runs the worker inside the API process. Used on the Render free preview
  `helm-api-agents-preview`. Limitation: Render free web services sleep after ~15 min without inbound HTTP; the optional
  self keep-alive (`HELM_KEEPALIVE_URL`) prevents that but consumes ~720 of the workspace's 750 free instance hours/month.
  Free instances also restart on deploy/maintenance; agents resume from persisted state after restart.
- **B — standalone worker on Linux:** `pnpm --filter @helm/api worker` (or `docker compose up -d worker`). Needs the same
  `DATABASE_URL` and `HELM_CREDENTIAL_KEY` as the API. systemd example:
  ```ini
  [Unit]
  Description=HELM agent worker
  After=network-online.target
  [Service]
  WorkingDirectory=/opt/helm
  EnvironmentFile=/etc/helm/worker.env   # DATABASE_URL, HELM_CREDENTIAL_KEY, HELM_LIVE_TRADING=false (mode 600)
  ExecStart=/usr/bin/pnpm --filter @helm/api worker
  Restart=always
  RestartSec=5
  [Install]
  WantedBy=multi-user.target
  ```
- **C — persistent cloud worker:** a Render Background Worker (paid, from ~$7/month) or any always-on VM/container running the
  same command; set the API to `HELM_AGENT_WORKER=off`. No code change needed — leases make it safe to overlap during migration.

## Measured capacity (local box, inline worker, 29 Nov 2026)
See `docs/MULTIUSER-TESTING.md`. 100 users / 200 active agents: all evaluated, 0 duplicate proposals, 0 orders, 0 isolation
leaks, API RSS 413→478 MB; time to first evaluation p50 30 s / p95 67 s (bounded by batch 25 / tick 5 s; raise batch or run a
second worker to scale). These numbers are from this box, not from the free Render instance (0.1 CPU, 512 MB), which will be slower.
