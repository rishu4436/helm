# HELM Agent — security model

| Boundary | Enforcement | Test |
|---|---|---|
| No autonomous execution | Agents only create proposals; orders exist only via `/v1/trade/confirm` with a single-use token from a fresh preview, built when the user opens the proposal. | `agents.test.ts` lifecycle, double-confirm, expired proposal |
| Explicit approval at activation | Order-capable agents need `approve: true` for the exact policy version; edits create a new version, pause the agent and require re-approval. Activation does not authorise any order. | "editing creates a new version…", acceptance run step `activate-without-approval` (400) |
| No real money | `HELM_LIVE_TRADING=false` asserted at API and worker boot; adapters reach only demo/paper/sandbox hosts; SIMULATED ledger is labelled. | env-guard tests, connectors tests |
| Risk checks | Validation (leverage ≤ agent max, no spot leverage, own account only, daily proposal/order caps); Shield verdict at proposal prep **and again** on the fresh preview. | "rejects unsafe configurations" |
| Stale data | Missing/stale/gappy candles → `STALE_DATA`, no trigger, no proposal. | "stale or missing market data…" |
| Idempotency | Bar-keyed trigger state; proposal dedupe per agent+bar; notification unique (user, channel, dedupeKey); confirm replay returns the same order. | restart recovery, two-worker race |
| Isolation | Every agent/proposal/notification/backtest/AI query is scoped by owner id; device tokens are bound to one user. | "User A cannot read or control User B's…", load test 0/400 leaks |
| Credentials | Exchange keys sealed (AES-256-GCM); the worker decrypts only server-side to read the owner's account for guardian conditions and previews. HELM never asks for exchange passwords, 2FA, recovery phrases or withdrawal permissions. | security package tests |
| Pause/archive safety | Pausing/archiving never cancels exchange orders or protective stops; archiving/disabling withdraws open proposals. | "paused agents are not evaluated…" |
| Operator controls | Global kill switch (`HELM_AGENT_KILL_SWITCH=true` or admin route); per-user "pause all" on companion and G2. | "kill switch suspends all evaluation" |
| No LLM in the loop | The worker imports no AI code; AI can only create DRAFT agents. | architecture; `ai.test.ts` no-execute tool loop |
