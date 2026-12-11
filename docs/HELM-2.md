# HELM 2.0 development notes

The development branch is `feature/helm-2-universal-assistant`, based on `a2c3542` of `rishu4436/helm`. The repository already contained a Fastify and PostgreSQL API, a Next.js companion, a Vite Even Hub app, provider adapters, signed demo execution, HELM Agents and BYOK orchestration. This branch extends those entry points and keeps the hosted rollout under the existing release process.

## Local setup

Use Node 22 or newer, pnpm 10, Docker Compose, a microphone, and the Even Hub simulator’s Linux dependencies. On Linux the simulator uses WebKitGTK. [Official simulator installation](https://hub.evenrealities.com/docs/test/simulator)

1. Copy `.env.example` to `.env`. Set separate random 32-byte base64 keys for `HELM_CREDENTIAL_KEY` and `HELM_SESSION_SECRET`. Both can be generated with `openssl rand -base64 32`.
2. Set `COINGECKO_API_KEY` in the backend’s ignored `.env` for independent market data. Leave it empty when exercising typed onboarding, pairing or the existing demo account flows. Confirm the subscription budget in CoinGecko before adjusting the server’s local caps.
3. Run `pnpm dev:g2`. The script waits for PostgreSQL and the local faster-whisper sidecar, applies migrations, and starts the API, worker, companion, glasses development server and official simulator. The first start downloads model weights. The Compose services can be stopped with `docker compose --profile stt stop`.
4. Open `http://localhost:3000` and select **Try HELM** to ask a market question immediately. To keep an account and pair a device, register and enter the simulator’s pairing code under **Glasses**.
5. Hold the simulator control, speak when **LISTENING** appears, and release. Double-tap cancels capture. The menu offers a tap-to-start and tap-to-finish path.
6. Configure and test a model in **Settings → AI Intelligence** for open-ended conversation. For a native single-owner install, start Ollama on the API host, run `ollama pull llama3.2:1b`, start HELM’s API with `HELM_AI_ALLOW_LOCAL=1`, then select **Ollama (local)** and model `llama3.2:1b`. Use `http://127.0.0.1:11434/v1` when the API and Ollama run on the same host outside containers. The built-in simulated account uses HELM’s local ledger and labels its receipts. [Ollama local API setup](https://docs.ollama.com/api/openai-compatibility)

`pnpm --filter @helm/glasses run pack` uses the official Even Hub CLI and creates `apps/glasses/helm.ehpk`. The local manifest targets the loopback API. For a physical G2 sideload, build with a phone-reachable HTTPS backend and add that origin to the app manifest and allowed origins. Use the Even Hub Portal for private testing when the app package is ready. [Packaging and permissions](https://hub.evenrealities.com/docs/ship/packaging)

## Capability matrix

| Capability | Implemented in this branch | Verification and limits |
|---|---|---|
| G2 input and audio | SDK long-press and release, guarded microphone start, 12-second cap, silence recovery, foreground cancellation and tap fallback | SDK 0.0.16 and simulator 0.9.5. Pairing, gesture dispatch, human microphone capture, chart rendering and no-speech recovery observed. Physical G2 testing is pending. |
| Speech recognition | Real local multilingual faster-whisper and opted-in OpenAI/Groq transcription through BYOK | Local service ran and rejected a silent WAV. Speech fixtures and cloud mock tests are test inputs. Live Hindi and Hinglish accuracy needs human validation. |
| Asset research | Coin name, ticker, CoinGecko ID, platform and contract lookup, ambiguity handling and bounded suggestions | Covers exchange-independent market reference prices, supply, ATH/ATL, market cap, FDV and volume. Contract lookups use CoinGecko platform identifiers. |
| Charts and technical analysis | Price history, OHLC, comparative returns, moving averages, RSI, MACD, Bollinger bands, realized volatility per sampling interval, drawdown, rolling volume change, support/resistance estimates and ATR | Preset windows are 1, 7, 30, 90 or 365 days. ATR uses actual OHLC data. The provider controls sampling. Missing data yields unavailable metrics. |
| Market summaries and onchain data | Global market, categories, trending tokens, 24-hour movers, derivatives underlyings and GeckoTerminal token liquidity | REST endpoints have separate entitlements. Pool-level charts, recent DEX trades, holder distribution, top traders, listing feeds, licensed news and WebSockets need further integration or entitlement evidence. |
| LLM orchestration | Voice prefers the account’s configured model. Ollama uses a JSON schema for read-only market research. HELM fetches verified prices and retains the active asset for timeframe-only follow-ups. | Local `llama3.2:1b` passed HELM’s capability probes and interpreted an audio test through faster-whisper. Live BYOK cloud inference still needs an acceptance check. [Ollama structured outputs](https://docs.ollama.com/capabilities/structured-outputs) |
| Portfolio and order previews | Provider-filtered portfolio and positions, per-account balances, limit and market entries, leveraged size clarification and reduce-only and stop previews | Binance, Bybit and OKX adapters are retained. Financial actions are limited to demo, paper and simulated environments. No new live venue check is implied by local runs. |
| HELM Agents and price alerts | Existing deterministic worker and risk controls, plus account-independent one-time CoinGecko price alerts | Price alerts use fresh observations, give one in-app notification and can be cancelled. No public 24/7 availability claim. |
| Operator controls | Fixed upstream host, per-user and global rate caps, calendar-month request reservations, admin usage and emergency disable | Budget counters use PostgreSQL. Deduplication, cache and circuit state are per service instance. Verified subscription values come from the provider usage endpoint. |

Official references for the wearable, external data, and existing exchange integrations. [Even Hub Device APIs](https://hub.evenrealities.com/docs/build/device-apis) · [CoinGecko API reference](https://docs.coingecko.com/reference/endpoint-overview) · [CoinGecko plans and attribution](https://www.coingecko.com/en/api/pricing) · [GeckoTerminal token data](https://docs.coingecko.com/reference/token-data-contract-address) · [Binance](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/general-info) · [Bybit](https://bybit-exchange.github.io/docs/v5/demo) · [OKX](https://www.okx.com/docs-v5/en/) · [OpenAI STT](https://developers.openai.com/api/docs/guides/speech-to-text) · [Groq STT](https://console.groq.com/docs/speech-to-text)

## API and security boundaries

| Endpoint | Request and access |
|---|---|
| `POST /v1/market/research` | Session or paired-device token, `view`, `assets` and optional supported `days`. Prefix with `id:` to select an exact CoinGecko ID. |
| `POST /v1/market/brief` | Session or paired-device token, `scope`. Liquidity requires a GeckoTerminal `network` ID and exact `address`. |
| `POST /v1/ai/chat` and `POST /v1/ai/voice` | User or device scope, optional `conversationId`. Voice receives bounded 16 kHz mono PCM16.|
| `GET/POST /v1/market/price-alerts` | List the caller’s alerts or enable a reviewed trigger with `assetId`, `direction` and `thresholdUsd`. |
| `DELETE /v1/market/price-alerts/:id` | Cancel an active caller-owned alert. |
| `GET /v1/admin/market-usage` | Companion session and exact HELM user ID in `HELM_MARKET_ADMIN_USER_IDS`. Use `?verify=true` to check CoinGecko’s subscription figures. UI at `/settings/market-usage`. |
| `POST /v1/trade/confirm` | Separate review action with an owner-bound, device-bound, expiring, one-time token and idempotency key. |

`COINGECKO_API_KEY` is mounted into the backend API and the monitoring worker. User provider secrets remain encrypted under the existing per-user and per-origin controls. Market operations use validated paths and response schemas with bounded payloads. The service reads `COINGECKO_MONTHLY_CREDIT_BUDGET`, `COINGECKO_RATE_LIMIT`, `COINGECKO_USER_RATE_LIMIT` and `COINGECKO_DISABLED`. HELM reserves attempts before making requests and labels these local estimates. The provider’s own credit balance can have a different billing period and usage outside HELM. [CoinGecko usage endpoint](https://docs.coingecko.com/reference/api-usage)

Independent data is attributed in the companion and on the wearable. Review commercial entitlements, attribution and redistribution conditions before public rollout. The current APIs expose application views with bounded rows and chart samples. [CoinGecko API terms](https://www.coingecko.com/en/api_terms)

Use “Alert me once when Bitcoin falls below 85000” for a one-time CoinGecko alert even when you already have exchange accounts. The unqualified price-alert phrase uses the one-time flow for users without a connected exchange and the existing Agent flow for users with a connected account.

Say “Mark resistance for ASTER” to show the estimated level as a labelled line on the chart. Say “Mark support and resistance on this chart” to use the active asset and timeframe. The estimates use the low and high of 20 prior regularly spaced CoinGecko price observations.

“Show me Bitcoin’s chart for seven days”, “Mark resistance”, “Make it 30 days”, and “Same for Ethereum” work as one conversation. Explicit chart requests use direct market lookup after transcription. Follow-ups carry the selected token, timeframe and markers until you change them. Ask HELM shows that context beside the composer; use **New chat** to reset it. On the glasses, the chart opens directly and the response menu remains one tap away.

## Verification so far

| Check | Observed result |
|---|---|
| Authenticated CoinGecko chart in Chromium | Seven-day Bitcoin chart rendered from 169 source observations. The 30-day follow-up reused the same conversation and rendered 721 observations. The observed request and canvas time was 3.0 and 2.3 seconds respectively. These two samples are a smoke check. |
| Local Llama and audio | A synthesized free-form request passed through real faster-whisper and `llama3.2:1b` in Ollama. HELM returned a seven-day Bitcoin chart from 169 live CoinGecko observations in 18.5 seconds on the Windows test host. The typed request returned the seven-day chart in 8.5 seconds, and a follow-up changed the view to 30 days with 721 observations in 7.1 seconds. |
| Warm-cache API latency | 20 serial seven-day Bitcoin chart requests returned in 14 ms at p50 and 24 ms at p95 on the local test host. This measures the API and excludes speech, model inference and rendering. |
| Chart follow-ups and companion entry | A paired-device chat returned Bitcoin’s chart, marked resistance, switched to 30 days, then switched to Ethereum with the 30-day window and marker intact. The four warm text API calls took 106–215 ms. Synthesized speech through the final Windows setup took 7.9–11.7 seconds per warm request, excluding G2 rendering. A mobile browser guest completed the chart and resistance flow and restored it after reloading. |
| Live research and comparison | ASTER resolved to CoinGecko ID `aster-2`. The API returned 13 available calculated metrics and a follow-up comparison with Hyperliquid. |
| Live read-only monitoring | A Bitcoin alert stayed inactive until explicit approval, evaluated against fresh CoinGecko data and delivered one notification approximately 12 seconds after approval. |
| Operator key exposure | The live chat response and 60 companion and G2 browser assets were checked for the operator key. All checks passed. |
| Local G2 package | The official CLI generated `apps/glasses/helm.ehpk` for Even App 2.2.10 or newer. |
| Wearable and speech recovery | The official simulator paired, dispatched hold and release, and showed recovery for no speech. The running local faster-whisper service returned an empty transcript for a silent WAV. A human microphone attempt reached Llama and rendered a Bitcoin chart in the simulator. The transcript did not capture the requested interval on the first attempt. |
| Release checks | Production builds, type checks, migration deployment to local PostgreSQL and the JavaScript dependency audit passed. Linux Compose configuration and shell syntax were parsed on Windows. Run the complete launch on the target Linux host. |

For this branch, signed demo venue execution, live BYOK cloud inference, speech accuracy across speakers and physical G2 hardware require separate acceptance checks. Sideload and release approval require a reachable backend and a verified package on the target device.

## Physical G2 checklist

- [ ] Pair in Even App, revoke the device and verify reconnect behavior.
- [ ] Grant, reject and revoke microphone access. Hold and release on both temples and the optional R1.
- [ ] Speak the Bitcoin chart, ASTER and Hyperliquid comparison scenarios, including English and Hindi/Hinglish speech.
- [ ] Check chart legibility, swipe between details, and follow up without reselecting the asset.
- [ ] Suspend, exit, disconnect and change networks while recording or waiting for a reply.
- [ ] In an exchange demo environment, check Cancel, explicit confirmation, timeout, duplicate tap and the reconciled receipt.
- [ ] Record microphone, transcription, model, data, rendering and end-to-end latency across repeated trials. Check battery impact if measurable.
- [ ] Verify which alerts arrive while HELM and the companion are closed.
