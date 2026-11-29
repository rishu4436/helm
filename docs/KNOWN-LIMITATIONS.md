# Known limitations

Stated plainly; none of these are hidden in the UI.

## Not verified

- **Real G2 glasses and R1 ring:** NOT RUN. Everything was verified on Even Hub simulator 0.9.5. Font, timing, BLE latency and microphone quality on hardware are unknown.
- **Human voice:** only synthetic Kokoro TTS speech was tested, including through the simulator microphone via a virtual audio source. STT is English only (`base.en`).
- **OKX logged in:** BLOCKED (region: India). The OKX adapter is tested with mocks and public endpoints only, and Trade-to-Protect stops are not wired for OKX.
- **IBKR paper** (gateway) and **Alpaca paper:** NOT RUN live.
- **Public deployment:** production runs UX 2.0 (see DEPLOYMENT). HELM Agents/Intelligence are on preview services only.

## Product gaps

- **Binance spot has no Trade-to-Protect.** The manifest has STOP_LIMIT but no STOP_MARKET, and HELM does not fake a market stop with a limit. Spot protection works on Bybit and the HELM simulator.
- **Recovery protects perps only.** For spot, use a new entry with a stop.
- After a partial spot sale that leaves the stop uncovered, HELM cancels the stop but **does not re-place a smaller one**. That would need a new confirmation, and it says so in Pulse.
- **Dust:** a spot "sell all" can leave sub-lot dust (for example 0.00006 SOL on Bybit Demo) that the venue will not accept.
- **Manifests say `verification: documented`** even for Binance/Bybit, which were verified with real demo credentials. The field is not updated automatically.
- No WebSocket streaming yet. Market data and account state are polled (portfolio cached for 3 s for display only; the trade engine never uses the cache).
- **Fees in previews** are the provider preview where available, otherwise a **labelled taker assumption** (0.1 % spot). The receipt shows the actual fee.
- The **demo user's policy raises the exposure caps** because the demo accounts are pre-funded with about $60k of BTC. Per-order caps are unchanged.
- The landing page demo covers overview, positions, Pulse, Compass, receipts and voice → confirm. Other menu items say "available in the real app".
- **Dead-button audit** clicks up to 30 buttons per page, so long lists are sampled.

## Engineering notes

- Simulator 0.9.5 rejects a rebuild when a list item is 64 UTF-8 bytes. HELM uses 63, although the docs say 64.
- Demo venues are slow at times (a preview can take about 10 s on Bybit Demo). The glasses ignore taps while a preview is in flight.
- Box resets wipe `/tmp`, so `scripts/dev-up.sh` restores the stack. Kill stale servers by PID.

## UX 2.0 preview (29 Nov 2026)
- Free Render preview API sleeps when idle; once it failed to wake until redeployed. Warm it (`/health`) before use.
- The Neon preview branch started as a copy of production data; credentials sealed with the production key cannot be opened by the preview API (preview uses its own key). Guests and new connections work normally.
- Voice through the simulator mic can clip the first word when audio starts as the mic opens; the automated run plays a WAV with 1.2 s leading silence (`tests/fixtures/voice/sim/`).
- OKX logged-in demo and physical G2 hardware: NOT RUN.

## HELM Agents + Intelligence (branch `feature/helm-agents`, 29 Nov 2026)
- **Not in production.** Preview only (Vercel preview, Render free web service with inline worker, Neon branch). Merging needs the owner's approval.
- **24/7 on free tier is best-effort:** the inline worker lives in a free Render web service (0.1 CPU, 512 MB). A self keep-alive stops idle sleep but uses ~720 of the workspace's 750 free hours/month; restarts on deploy/maintenance pause monitoring for ~1–2 min. Bars missed while down are not replayed as triggers (by design: no stale signals). A paid background worker or a Linux box is needed for dependable 24/7 monitoring.
- **Cloud AI providers not live-verified:** adapters for OpenAI, Anthropic, Gemini, xAI, Qwen, DeepSeek, Groq, Mistral, OpenRouter, Together, Fireworks are mock-tested only; no developer-funded keys may be used. Only local Ollama `qwen2.5:1.5b` was verified live (self-hosted).
- **Local models on hosted HELM are refused** (`AI_LOCAL_DISABLED`); hosted users need a cloud key.
- **Small models** (1.5 B) sometimes pick odd tool arguments; HELM validates and normalises them, but answers can be shallow.
- **BYO-key speech-to-text** (OpenAI / Groq) is implemented and mock-tested, not live-verified. The hosted preview has no STT server.
- **External notifications:** only in-app is active on the preview; Telegram delivery needs the operator's own bot token (not configured). Email/push: NOT SUPPORTED.
- **Backtests** cannot use account-dependent conditions (portfolio/position) or historical funding; max 5000 candles.
- **Try HELM Basic replay** uses synthetic prices (clearly labelled); its sandbox position lives in the browser page only.
- **Capacity** measured on this box only (100 users / 200 agents OK; first evaluation p95 67 s at that backlog). Hosted capacity is lower and was not load-tested.
- **Docker artifacts** (`Dockerfile`, `docker-compose.yml`) are not build-verified here (no Docker on this machine).
- **Physical G2 hardware and human voice:** NOT RUN for agents/Ask HELM (simulator + synthetic speech only).
- **AI connections created before the audit fixes** are `UNTESTED` and answer-only until the user presses Test (capability probes). Small models may be rated `LIMITED`; local qwen2.5:1.5b passed all three probes (`FULL`).
- **Agent default max total exposure** is now $10,000 (was lower) because the confirm-time exposure check counts the whole simulated account (~$5.4k seeded).
- **Hosted pause race** is verified black-box (pauses at random times across worker ticks); the exact mid-evaluation interleaving is proven by deterministic unit tests with a commit hook.
- **Local `helm_load` database** was accidentally used as a Prisma shadow DB during the audit work and its load-test data was wiped (schema re-applied); re-run `scripts/agents-load.ts` to regenerate.
