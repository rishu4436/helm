# HELM for Even Realities G2

HELM is a conversational crypto assistant for Even Realities G2. Hold the touchpad to speak and release to ask. The companion opens on Ask HELM, where you can research markets, review connected demo accounts and prepare actions.

The HELM 2.0 development branch adds independent CoinGecko research, charts, technical indicators, GeckoTerminal token liquidity and one-time price alerts. Users can research markets without connecting an exchange or adding an AI provider. See the [setup, capability and verification notes](docs/HELM-2.md).

- **Glance** at the whole book and **ask by voice** ("buy 100 dollars of BTC" gets "Which exchange?").
- **Trade with the ring.** Nothing is sent until you've seen the **Trade Impact** and **Risk check** and confirmed. Cancel is selected by default.
- **Trade-to-Protect** sizes a reduce-only stop from the actual fill. It can also add a stop to a position that has none, and it only says PROTECTED once the exchange lists the stop.

**New — HELM Agents + HELM Intelligence (live in production since 29 Nov 2026, 14:34 IST):**
- **HELM Agents** — persistent, server-side monitoring agents (31 templates: sentinels, strategies, guardians, portfolio) that keep running with the browser and glasses closed, detect conditions on completed candles, prepare proposals and notify you. They **never auto-execute**: every action goes through a fresh preview and your explicit confirm. No LLM is involved.
- **HELM Intelligence (optional, bring your own key)** — Ask HELM in the companion and on G2 by voice or text, with your own OpenAI / Anthropic / Gemini / xAI / Qwen / DeepSeek / Groq / Mistral / OpenRouter / Together / Fireworks / OpenAI-compatible key (or local Ollama when self-hosting). Keys are AES-256-GCM encrypted; the model can only read data, prepare previews and draft agents. HELM works fully without it, and the operator pays $0 for AI.
- **Try HELM Basic** — a labelled deterministic market replay to watch an agent trigger, review a proposal and confirm it in an isolated sandbox.
- Preview: [companion](https://helm-git-feature-helm-agents-rishu4436s-projects.vercel.app) · [API worker health](https://helm-api-agents-preview.onrender.com/v1/agents/worker/health)

Built for the **Heads Up: Even Realities Hackathon** (TVM Ventures × Daos Hub, DoraHacks), **Exchanges & Stocks** track.

The existing hosted version is documented in the [deployment notes](docs/DEPLOYMENT.md). [Companion website](https://helm-silk-rho.vercel.app) · [API health](https://helm-api-v8lu.onrender.com/health) · [Source](https://github.com/rishu4436/helm)

The hosted site is **demo / paper / sandbox only**. **Try the demo** opens simulated Binance, Bybit and OKX accounts. You can also register and connect your own demo keys. Live trading is hard-disabled. On the 2.0 branch, spoken input uses a real transcription service or offers typed input.


> ### Safety
> - **Demo, paper and sandbox only.** Live trading is hard-disabled: `HELM_LIVE_TRADING` must be `false`, or the guard throws.
> - An **environment guard** allow-lists demo/paper/sandbox hosts and blocks production signed endpoints before any network call.
> - HELM **never asks for exchange passwords, 2FA codes, recovery phrases or withdrawal permission**, and it has no withdraw/transfer code path. Keys with withdraw scope are downgraded to LIMITED.
> - Keys are validated before storage, encrypted with AES-256-GCM on the backend, and **never reach the glasses or the browser**.
> - Every order needs a **preview plus a single-use 45 s confirmation**. Timeouts are **reconciled, never retried**. "Close everything" is an **itemized, reduce-only** review, never a broadcast. Coinbase static-sandbox responses are labelled and never shown as fills.
> - Nothing here is financial advice.

## Setup in minutes

Requirements: Node 22+, pnpm 10, PostgreSQL 16/17, and Python 3.11+ (for local STT). Linux simulator only: `libwebkit2gtk-4.1-0`.

For a self-contained Linux session with Docker Compose, copy `.env.example` to `.env`, generate separate values for `HELM_CREDENTIAL_KEY` and `HELM_SESSION_SECRET`, and run `pnpm dev:g2`. The script starts PostgreSQL, the API, companion, agent worker, real local transcription, Vite and the official Even Hub simulator. See [local setup](docs/HELM-2.md#local-setup).

```bash
pnpm install
cp .env.example .env && cp .env.example apps/api/.env
# set HELM_CREDENTIAL_KEY=$(openssl rand -base64 32) and HELM_DEMO_PASSWORD in both files (never commit them)

# databases (any Postgres; dev used a throwaway cluster on :5444)
createdb -h 127.0.0.1 -p 5444 -U helm helm_dev && createdb -h 127.0.0.1 -p 5444 -U helm helm_test
pnpm --filter @helm/api db:deploy
DATABASE_URL=postgresql://helm@127.0.0.1:5444/helm_test pnpm --filter @helm/api db:deploy

pnpm stt:setup && pnpm stt:serve &    # local faster-whisper on 127.0.0.1:8178 (optional; typed input works without it)
pnpm dev:api                          # http://localhost:4000 (set HELM_AGENT_WORKER=inline, or run `pnpm --filter @helm/api worker`)
pnpm dev:companion                    # http://localhost:3000
pnpm dev:glasses                      # http://localhost:5173
cd apps/glasses && npx evenhub-simulator --automation-port 9898 http://localhost:5173
```

Docker alternative: `docker compose up` (see [DEPLOYMENT](docs/DEPLOYMENT.md)). After a machine restart, `bash scripts/dev-up.sh` brings Postgres, STT, API and companion back.

**First run:**

1. Register in the companion.
2. Open **Ask HELM** or **Market intelligence** for research. Add your own AI provider under **Settings → AI Intelligence** for open-ended conversation.
3. Tap the splash on the glasses and enter the 6-character code under **Devices**.
4. Hold the touchpad and speak. To test order previews, add a simulated HELM account or connect a supported exchange demo account with read and trade permissions.

**Package the plugin:** `cd apps/glasses && pnpm run pack` produces `helm.ehpk`.

## Docs

| | |
|---|---|
| [HELM 2.0](docs/HELM-2.md) | Local launch, capability matrix, API, verification and hardware checklist |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Components, request path, data model, renderer |
| [PRODUCT-SPEC](docs/PRODUCT-SPEC.md) | What HELM does, principles, features per surface |
| [EXCHANGE-ADAPTERS](docs/EXCHANGE-ADAPTERS.md) · [PROVIDER-CAPABILITIES](docs/PROVIDER-CAPABILITIES.md) · [CONNECTION-FLOWS](docs/CONNECTION-FLOWS.md) | Providers, capabilities, pairing and key handling |
| [ORDER-LIFECYCLE](docs/ORDER-LIFECYCLE.md) · [RISK-ENGINE](docs/RISK-ENGINE.md) · [TRADE-TO-PROTECT](docs/TRADE-TO-PROTECT.md) | How an order moves, Shield, protection and cleanup |
| [GLASSES-UX](docs/GLASSES-UX.md) · [VOICE-COMMANDS](docs/VOICE-COMMANDS.md) | Screens, gestures, G2 limits, voice grammar |
| [SECURITY](docs/SECURITY.md) · [DEPLOYMENT](docs/DEPLOYMENT.md) | Safety rails, secrets, secret scan; local stack and packaging |
| [TEST-REPORT](docs/TEST-REPORT.md) · [DEMO-RUNBOOK](docs/DEMO-RUNBOOK.md) · [KNOWN-LIMITATIONS](docs/KNOWN-LIMITATIONS.md) | Exact commands with PASS/FAIL/BLOCKED/NOT RUN and evidence; how to run the demo; honest gaps |
| [HACKATHON-SUBMISSION](docs/HACKATHON-SUBMISSION.md) · [DEMO-VIDEO-PLAN](docs/DEMO-VIDEO-PLAN.md) · [LICENSE-DECISION](docs/LICENSE-DECISION.md) | Submission text, video plan, MIT license |
| [AGENT-ARCHITECTURE](docs/AGENT-ARCHITECTURE.md) · [AGENT-WORKER](docs/AGENT-WORKER.md) · [AGENT-STRATEGIES](docs/AGENT-STRATEGIES.md) · [AGENT-BACKTESTING](docs/AGENT-BACKTESTING.md) · [AGENT-SECURITY](docs/AGENT-SECURITY.md) | HELM Agents: runtime, worker ops, strategy maths, backtests/replay, safety |
| [AI-BYOK](docs/AI-BYOK.md) · [AI-PROVIDERS](docs/AI-PROVIDERS.md) · [AI-SECURITY](docs/AI-SECURITY.md) · [VOICE-ARCHITECTURE](docs/VOICE-ARCHITECTURE.md) | HELM Intelligence (bring your own key), providers, security boundaries, voice path |
| [MULTIUSER-TESTING](docs/MULTIUSER-TESTING.md) · [DEMO-PLAN](docs/DEMO-PLAN.md) | Load/isolation results; agents demo scenario |
| [PROGRESS](docs/PROGRESS.md) · [RESEARCH](docs/RESEARCH.md) · [STT](docs/STT.md) | Build log, sources, speech-to-text notes |

## Repo layout

```
apps/api         Fastify 5 + Prisma: auth, pairing, connections, trade engine, Shield, Pulse, voice, recipes, audit
apps/glasses     Even Hub plugin (SDK 0.0.16) → helm.ehpk
apps/companion   Next.js 15 companion website (+ Playwright e2e)
packages/        shared · connectors · trading-core · risk-engine · portfolio · pulse · voice-engine · security
                 agent-engine (strategy DSL, indicators, triggers, backtester, replay) · ai-engine (BYOK adapters, SSRF guard, intents, tool loop)
services/stt     local faster-whisper sidecar
scripts/         dev-up, live demo runs (redacted evidence), simulator driver, cleanup, secret checks
evidence/        real run outputs and screenshots
```

## Status at a glance

UX 2.0 is live on the companion and API (29 Nov 2026). Hosting, deployment ids and rollback steps are in [DEPLOYMENT](docs/DEPLOYMENT.md). The full test table is in [TEST-REPORT](docs/TEST-REPORT.md).

- **PASS:** 276 tests; 46 Playwright tests; real Binance Demo and Bybit Demo runs, including Trade-to-Protect recovery (25/25); scripted simulator flows; secret scan (0 leaks).
- **BLOCKED:** OKX logged in (region).
- **NOT RUN:** IBKR paper, real G2 hardware, a human voice.
- **Agents/AI branch (29 Nov):** Vitest 464 passed / 6 live-only skipped; hosted preview e2e 4/4; agent → real Binance Demo order after explicit confirm (FILLED, then flattened); Even Hub simulator flows 09 (agents) and 10 (Ask HELM by voice) PASS; live local Ollama qwen2.5:1.5b 6/6; 100-user local load test with 0 duplicates / 0 isolation leaks. Cloud AI providers are not live-verified (no developer-funded keys by design). Details in [TEST-REPORT](docs/TEST-REPORT.md).

## What existed before Nov 23, 2026

- The Even Realities **minimal template** (`apps/glasses/index.html`, `vite.config.ts`, `tsconfig.json`), plus Even Realities' published SDK, simulator, CLI and pretext packages.
- Open-source libraries and models listed in the `package.json` and `services/stt` requirements: Fastify, Prisma, Next.js, React, Tailwind, Zod, decimal.js, Vitest, Vite, Playwright, faster-whisper and the Whisper `base.en` weights. Kokoro TTS was used only to generate the test voice fixtures.
- Public exchange API documentation (sources in `docs/RESEARCH.md`).

Everything else in this repo was written during the build week, starting Nov 23, 2026.

## License

[MIT](LICENSE) © 2026 Rishu Kumar Gupta (Rishabh Originals). See [LICENSE-DECISION](docs/LICENSE-DECISION.md).
