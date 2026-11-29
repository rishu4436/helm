# HELM Agents + HELM Intelligence — final report (spec §51)

_29 Nov 2026, IST. Branch `feature/helm-agents`, merged into `main` (`6d5f4d9`) and **live in production since 14:34 IST** with the owner's approval. All runs automated, no human participants._

## Deployment URLs
- Companion preview: https://helm-git-feature-helm-agents-rishu4436s-projects.vercel.app
- API + inline worker (Render free): https://helm-api-agents-preview.onrender.com — `/health`, `/health/worker`, `/v1/agents/worker/health`
- Database: Neon `mute-band-45994041` branch `helm-agents-preview` (`br-old-smoke-binq1ip3`)
- **Production (Agents + Intelligence + UX 2.0):** https://helm-silk-rho.vercel.app · https://helm-api-v8lu.onrender.com (Vercel `dpl_DqpzBxFd3r4tFZdupzpeBLwaUMhe`, Render `dep-dc5ukb4o3iic73djd5jg`, inline worker HEALTHY). Production smoke all PASS: `evidence/agents/production/results.md`.

## Classification

### IMPLEMENTED AND VERIFIED
- Agent engine: strategy DSL, 12 market-series operands (SMA, EMA, RSI, MACD, Bollinger, ATR, highest/lowest, % change, volatility, price, volume), evaluator with traces, edge/level trigger state machine (debounce, cooldown, re-arm, max triggers), 31 templates, validation, backtester (no look-ahead), deterministic replay — 63 unit tests.
- Agent runtime: Prisma models + migration `20261129064651_helm_agents`; multi-user Postgres-lease worker (SKIP LOCKED, fair per-user batching, heartbeats, crash/restart recovery, kill switch); shared market data; proposals through the existing preview → confirm path; deduplicated notifications — 17 integration tests.
- Agent never auto-executes; explicit approval at activation; fresh preview + explicit confirm per order — tests + acceptance run.
- **Genuine Demo receipt from an agent:** Binance Demo spot BTC buy ≈ $20 FILLED after explicit confirm, then flattened (`evidence/agents/acceptance-run.json`).
- Agent Studio (dashboard, 8-step wizard with rule builder, detail/history/versions, proposal review, backtest lab, notification settings) — Playwright local + hosted.
- Persistent monitoring on hosted preview: browser closed, server-side worker evaluates and prepares a proposal (hosted e2e 2/2).
- G2 Agents section + G2 Ask HELM conversation in the official Even Hub simulator (flows 09 and 10 PASS).
- Try HELM Basic: labelled deterministic replay → proposal → confirm in isolated replay sandbox → history (local + hosted e2e).
- HELM Intelligence BYOK: AiProviderConfig/Conversation/Message/Usage (migration `20261129073102_helm_intelligence`), AES-256-GCM sealed keys with per-connection AAD, SSRF guard, hybrid chat (safety → deterministic → LLM tool loop → provider fallback → deterministic fallback), daily request/token limits, no execute tools, prompt-injection rule — 27 tests.
- Settings → AI Intelligence 5-step wizard and Ask HELM page — Playwright, including a **live local Ollama qwen2.5:1.5b** connection and model answer.
- Live local model: Ollama `qwen2.5:1.5b`, 6/6 live tests.
- Multiuser: 100 users / 200 agents locally — 0 duplicate proposals, 0 orders, 0/740 isolation leaks.
- Free keep-alive for the agents preview (`HELM_KEEPALIVE_URL`), active.
- Neon role passwords rotated on `ux-v2-preview` (12:59 IST) and `helm-agents-preview` (13:00 IST); both preview APIs redeployed and healthy (`db: ok`).
- G2 Home refresh no longer resets the list highlight every 15 s when only values change (bug found during this run; fixed with tests).

### IMPLEMENTED BUT NOT LIVE-VERIFIED
- Cloud AI adapters: OpenAI, Anthropic, Gemini, xAI, Qwen, DeepSeek, Groq, Mistral, OpenRouter, Together, Fireworks, generic OpenAI-compatible (mocked protocol tests only; no developer-funded keys allowed). Needs a user's own key to verify.
- BYO-key speech-to-text (OpenAI whisper-1, Groq whisper-large-v3-turbo).
- Telegram notification delivery (needs operator bot token); retry/backoff logic is tested with mocks.
- Standalone worker process and Docker/compose artifacts (worker-main runs locally in tests; images not built — no Docker here).
- Bybit Demo agent execution (adapter verified earlier for manual trades; agent acceptance ran on Binance Demo). The open Bybit Demo BTCUSDT long 0.002 + its stop were **not touched**.

### SIMULATED
- Hosted guests trade HELM-SIMULATED accounts (labelled). Agent `simulation` mode fills only the isolated SIMULATED ledger.
- Try HELM Basic replay uses synthetic prices (labelled) and an in-page sandbox.
- Voice tests use synthetic Kokoro speech (simulator mic) — not human speech.

### BLOCKED
- OKX logged-in testing (banned in India; not attempted).
- Local AI runtimes on hosted HELM (blocked by design: `AI_LOCAL_DISABLED`).

### NOT SUPPORTED
- Autonomous execution, real-money trading, withdrawals/transfers, AI-initiated execution, email/push notifications, backtests on account-dependent conditions or historical funding.

### NOT RUN
- Physical G2 hardware / R1 ring; genuine human speech.

## Architectural decisions
Postgres-only scheduling (no Redis) with leases; one shared market-data cache; agents produce proposals, never orders; reuse of the existing preview/Shield/confirm path; no LLM in the agent runtime; BYOK with server-side sealing and no shared key; hosted servers refuse private endpoints; deterministic paths first so AI is optional; replay for predictable demos instead of manipulating real conditions.

## Tests
- Vitest 465 passed / 6 live-only skipped; typecheck PASS; live Ollama 6/6.
- Playwright local: 64/64 PASS (5 hosted-only skipped). Hosted preview: 4/4.
- Simulator: flows 09, 10 PASS. Load: 4 levels PASS.

## Resource use / 24/7 limits
Inline worker on Render free (0.1 CPU/512 MB) with keep-alive (~720 of 750 free hours/month in the workspace). Restarts pause monitoring briefly; missed bars are not replayed as triggers. Local measurement: 200 agents → RSS 413→478 MB, first evaluation p95 67 s under a cold backlog. Dependable 24/7 needs a paid background worker (~$7/mo) or a Linux box (see `AGENT-WORKER.md`, `DEPLOYMENT.md`).

## Costs
$0 so far (Vercel hobby preview, Render free, Neon free). Operator AI cost $0 by design.

## To go live (needs the owner's yes)
1. Merge `feature/helm-agents` → `main`. 2. Apply the two migrations to Neon `main` (direct URL). 3. Set `HELM_AGENT_WORKER=inline` (or deploy a background worker) and optionally `HELM_ADMIN_TOKEN` on `helm-api`. 4. Redeploy API, then companion. 5. Re-run hosted smoke. 6. Recommended separately: rotate the production Neon password.

## Security notes (honest)
- During this run, a debugging command printed the **local dev** `HELM_DEMO_PASSWORD` and part of the **local** `HELM_CREDENTIAL_KEY` into tool output (local machine only; never committed or deployed). Recommend rotating the local demo password. The local credential key was not rotated because that would invalidate locally sealed Demo exchange credentials.
- Secret scan of the branch diff: only obvious test fixtures (`sk-test-…`); current preview DB passwords do not appear in git history.
- Four local one-off operator scripts were accidentally committed in `4fe5ba4` and untracked again in `62fdd13` (they remain in branch history; they contain no secrets).

## Source-audit fixes (2026-11-29, IST)
| Finding | Status | How | Regression tests |
|---|---|---|---|
| P0-1 preview concurrency | FIXED+TESTED | One executable preview per opportunity; review atomically supersedes older previews/tokens; confirm locks proposal+agent rows, requires the current preview, re-checks daily orders (incl. in-flight), notional, leverage, total exposure | agents.test.ts P0-1 ×3; preview adversarial: old preview 409 PREVIEW_SUPERSEDED, 8 concurrent confirms → 1 order |
| P0-2 pause/edit vs worker | FIXED+TESTED | Guarded commit: `SELECT … FOR UPDATE` on Agent; requires ACTIVE + lease owner + evaluated version | agents.test.ts P0-2 ×3; preview adversarial: no proposals after pause, none for stale version |
| P0-3 custom endpoint | FIXED+TESTED | `pinnedFetch` (validated lookup at connect, IPv6/metadata blocks, no redirects, 2 MiB cap, ≤90 s), origin-bound key AAD, key wiped on URL change | ssrf.test.ts ×8, ai.test.ts P0-3; preview: 8 bad endpoints + rbndr.us rebinding blocked, NEEDS_KEY on URL change |
| P1-1 fallback consent | FIXED+TESTED | Explicit opt-in fallback list; portfolioAccess per connection; Settings UI | ai.test.ts P1-1 |
| P1-2 hard budget | FIXED+TESTED | Conditional-UPDATE reservation before every provider request, reconcile after | ai.test.ts P1-2 ×2; preview: 10 concurrent chats, limit 2 → 2 requests |
| P1-3 LLM pausing | FIXED+TESTED | `propose_agent_change` card only; user confirms (Guardian extra confirm) in companion + G2 | ai.test.ts, glasses controller test, e2e (local, preview, prod) |
| P1-4 capability probes | FIXED+TESTED | reply + tool + JSON-intent probes → FULL/LIMITED/UNAVAILABLE; non-FULL answer-only, actions via deterministic parser | ai.test.ts P1-4 ×2; live Ollama qwen2.5:1.5b = FULL |

Deploys: preview Render dep-dc601n4ipgvc73bbipt0 (live 16:10 IST), Vercel preview dpl_5C5AokWZbZPNgrdGMvK1GjWSJM6d; production Neon migration
20261129103000_agents_audit_fixes applied 16:48 IST; Render helm-api dep-dc60k8l6e07s73cdjg7g (live 16:49 IST), Vercel production
dpl_Ha9avVcgXguAtvicBAZ4xA59WMhH (main 2e13975). Prod smoke 13/13, hosted Playwright 9/9. Rollback targets: Vercel dpl_DqpzBxFd3r4tFZdupzpeBLwaUMhe, Render dep-dc5ukb4o3iic73djd5jg.
