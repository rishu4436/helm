# HELM Agent — architecture

_Last updated 29 Nov 2026 (branch `feature/helm-agents`)._

HELM Agents are persistent, per-user monitoring programs that run **server-side, independently of the browser or the G2 glasses**.
They evaluate deterministic strategy rules on shared market data, detect conditions, prepare financial proposals, and notify
the user. **They never execute on their own**: every exchange action goes through the existing HELM preview → explicit confirm
path (fresh preview, Shield risk check, single-use confirm token). No LLM is involved anywhere in the agent runtime.

```
 Companion (Next.js)      G2 glasses (Even Hub)         Ask HELM (optional BYOK LLM)
        │  /v1/agents…           │ /v1/agents… (device token)      │ draft_agent tool → DRAFT only
        ▼                        ▼                                 ▼
 ┌──────────────────────────── HELM API (Fastify) ─────────────────────────────┐
 │ routes/agents.ts  — CRUD, validate, activate(approval), pause/resume/archive  │
 │                     proposals → fresh preview → /v1/trade/confirm (existing)  │
 │ routes/agents.ts  — backtests, replay (Try HELM Basic), worker health, kill   │
 │ agents/service.ts — policy versions, lifecycle transitions, audit             │
 └───────────────┬─────────────────────────────────────────────┬────────────────┘
                 │ PostgreSQL (Prisma)                         │
 ┌───────────────▼────────────┐       ┌────────────────────────▼───────────────┐
 │ Agent, AgentVersion,        │◄─────►│ AgentWorker (inline or standalone)      │
 │ AgentEvaluation, AgentEvent,│ lease │  claim due agents FOR UPDATE SKIP LOCKED│
 │ AgentProposal, Backtest,    │       │  MarketDataService (shared candles,     │
 │ NotificationDelivery,       │       │   one fetch per venue/symbol/timeframe) │
 │ WorkerHeartbeat, KillSwitch │       │  evaluate → decideTrigger → proposal    │
 └─────────────────────────────┘       │  notify (in-app, Telegram if linked)    │
                                       └─────────────────────────────────────────┘
```

## Packages and modules

| Module | Role |
|---|---|
| `packages/agent-engine` | Pure, deterministic, no I/O: strategy DSL (zod), indicators, evaluator with explanation traces, trigger state machine (edge/level, debounce, cooldown, re-arm, max triggers), lifecycle transitions, 30 templates, validation, backtester, deterministic replay. |
| `apps/api/src/agents/worker.ts` | Multi-user worker. Postgres-backed scheduling (no Redis), leases, fair per-user batching, heartbeats, crash recovery. |
| `apps/api/src/agents/market-data.ts` | Shared candle cache + public venue klines (Binance/Bybit), stale-data and gap detection. |
| `apps/api/src/agents/account-metrics.ts` | Portfolio/position scalars from the user's own connected Demo/Paper/SIMULATED accounts (server-side decrypt only). |
| `apps/api/src/agents/notify.ts` | Deduplicated notification deliveries (unique user+channel+dedupeKey), quiet hours, Telegram (optional, own bot token). |
| `apps/api/src/agents/service.ts` | Agent CRUD, versioning, status transitions; archive/disable withdraws open proposals. |
| `apps/companion/app/(app)/agents/*` | Agent Studio: dashboard, 8-step wizard + no-code rule builder, detail/history/versions, proposal review, backtest lab, replay demo. |
| `apps/glasses/src/nav/*` | G2 Agents section: Home row, list/status, pause/resume/pause-all, opportunity → fresh preview → standard review/confirm. |

## Data model (migration `20261129064651_helm_agents`)

`Agent` (owner, account, status, runState, policy JSON, current version, `nextRunAt`, lease owner/expiry, trigger state),
`AgentVersion` (immutable policy snapshots), `AgentEvaluation` (every evaluation: data timestamp, satisfied, trace, outcome),
`AgentEvent` (CREATED, ACTIVATED, PAUSED, TRIGGERED, PROPOSAL_CREATED, NOTIFIED, …), `AgentProposal` (OPEN → REVIEWING →
EXECUTED / DISMISSED / EXPIRED / BLOCKED / SIMULATED / FAILED, linked to the order created by the normal confirm path),
`Backtest`, `NotificationDelivery`, `NotificationPreference`, `WorkerHeartbeat`, `AgentKillSwitch`.

## Lifecycle

Agent status: `DRAFT → ACTIVE ⇄ PAUSED → COMPLETED | EXPIRED | DISABLED | ERROR | ARCHIVED` (see `lifecycle.ts`).
Run state while ACTIVE: `IDLE, EVALUATING, WAITING, TRIGGERED, AWAITING_APPROVAL, BLOCKED_BY_RISK, STALE_DATA`.
Activation of an agent that can prepare orders requires an explicit `approve` acknowledgement; activation never authorises
any future order. Pausing/archiving never cancels exchange orders or protective stops.

## Execution modes

| Mode | What happens on trigger |
|---|---|
| `monitor` | Event + notification only. |
| `advisory` | Event + notification with an explanation and suggested action (no proposal). |
| `approval` | A proposal is prepared (side, size, stop, Shield verdict at prep time). The user opens it → a **fresh** preview is built from current data → explicit confirm → order on the user's Demo/Paper/SIMULATED account. |
| `simulation` | As approval, but the fill is written to HELM's isolated SIMULATED ledger (not an exchange) and labelled SIMULATED. |

There is no autonomous mode. `HELM_LIVE_TRADING=false` is asserted at boot of API and worker.
