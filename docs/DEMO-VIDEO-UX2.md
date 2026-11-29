# HELM UX 2.0 — demo video shot list (problem → solution)

**Brief (organizers + owner):** one real moment from a user's day, played start to finish; running live on the
official Even Hub G2 simulator with **real demo data** (no slides); step-by-step account connection in the companion;
one sentence on what HELM does that Even AI can't do on its own; **1–3 min** (target **2:20–2:40**).
Natural **Chatterbox** narration (same voice/settings as v2), short **Rishabh Originals** intro/outro, a **gesture inset**
(R1 ring / temple pad: swipe · tap · double-tap) in the lower-right corner whenever the glasses are on screen.
Every scene answers a named problem.

**The moment:** 08:40, Rishabh is walking to a meeting, coffee in one hand, phone in his pocket. Last night he opened a
BTC long on Bybit from his phone and forgot the stop. BTC is down 1–2 % this morning.

## The four problems (stated in the first 20 s, then solved one by one)
| | Problem | Solved in scene |
|---|---|---|
| P1 | Juggling several exchange apps: three logins, three balances, no single total | 2, 3 |
| P2 | Eyes and hands are busy; unlocking a phone and digging through an app is not possible on the move | 3, 6 |
| P3 | Missing a move: you only see the price when you open the app | 5 |
| P4 | A position left with **no stop** | 4 |

## Scenes
| # | Time | Problem | Picture (all real) | Narration (Chatterbox, ≈ 150 wpm) |
|---|---|---|---|---|
| 0 | 0:00–0:04 | — | Rishabh Originals intro → "HELM for Even Realities G2" | — |
| 1 | 0:04–0:20 | P1–P4 | Problem cold open: phone home screen with three exchange apps (generic tiles, no third-party logos), quick cuts: three logins, three balances, a price notification missed, a position row reading "no stop". Kinetic captions: *3 apps · 3 balances · hands busy · no stop* | "Most traders I know juggle three exchange apps. On the move your hands are busy, you miss the move, and last night's position still has no stop." |
| 2 | 0:20–0:50 | P1 | **Companion, step by step** (Playwright recording at 1440×810): Exchanges → Binance card → *Demo* → paste API key + secret (masked, blurred in edit) → Test → **Connected · DEMO**; same for Bybit Demo · Unified; the OKX card shows the same standard form (caption: *OKX supported — not tested from India*); Devices → pair: code on the G2 → Approve. | "Once, in the companion, I connect my demo accounts with trade-only keys — never withdrawal keys — and pair the glasses." |
| 3 | 0:50–1:05 | P1 P2 | **G2 simulator, Home glance** (0 gestures): total across Binance + Bybit demo, open P/L, health, freshness; row 1 **"! BTC LONG on Bybit has no stop"**; allocation ribbon. Inset: no gesture. | "On the glasses, one glance: everything across both exchanges — and the one thing that needs me." |
| 4 | 1:05–1:35 | P4 | Tap the alert → **Add protection** → *Stop 3 %* → Review (stop price, P/L if triggered, places no new exposure) → Confirm screen with **Cancel highlighted** → swipe → tap Confirm → Receipt **PROTECTED**, only after Bybit lists the stop. Inset: tap · tap · tap · swipe · tap. Real Bybit Demo stop order. | "Tap, pick three percent, review. Cancel is always selected first; I swipe to confirm. HELM shows Protected only once Bybit lists the stop." |
| 5 | 1:35–1:50 | P3 | Home → **Markets**: watchlist with 24 h change → BTC snapshot (24 h chart from Binance Demo klines) → venue compare (cost for my size). Inset: swipe · tap. | "Two taps and I see the move and which venue is cheapest for my size." |
| 6 | 1:50–2:15 | P2 | **Voice**: Home → Voice command → spoken *"Buy 100 dollars of BTC"* (played into the simulator mic, local faster-whisper) → **Which exchange?** → Binance Demo · Spot → Review → Confirm → Receipt **FILLED**, read back from Binance Demo. Inset: tap · voice · tap · swipe · tap. Real Binance Demo order. | "Or I just say it. HELM asks which exchange, previews cost and risk, and executes only when I confirm — then reads the fill back from Binance." |
| 7 | 2:15–2:25 | safety | One quick double-tap on a second review → footer **"Canceled · nothing was sent"**; Activity: last receipt on top, alert resolved. | "Double-tap cancels. Nothing is ever sent without my tap." |
| 8 | 2:25–2:35 | Even AI line | End card: *One glance. Every exchange. Nothing executes unseen.* + disclaimer | "Even AI can answer questions; HELM connects your own exchange accounts, previews the exact order and its risk, and executes only after you confirm on the glasses." |
| 9 | 2:35–2:40 | — | Rishabh Originals outro + *Demo/paper accounts only. Not financial advice.* | — |

## Capture plan (all local; keys never leave the box)
1. `bash scripts/dev-up.sh`, glasses dev server :5173, `pactl set-default-source speakers.monitor`, simulator with `--automation-port 9898`.
2. `npx tsx scripts/check-flat.ts` → both demo accounts flat. `npx tsx scripts/open-unprotected-demo.ts`-style tiny Bybit Demo BTC long **without** a stop (smallest size), standing in for "opened from the phone last night".
3. Record glasses with the existing poller (`video/scripts/rec_glasses.py`, ~12 fps) while `scripts/sim-ux2.py` drives a flow built from `scripts/sim-flows-ux2/06`, `03` and `07` but pointed at the **demo** accounts (Bybit Demo · Unified for the stop, Binance Demo · Spot for the $100 buy). Log gestures with timestamps for the inset.
4. Companion: Playwright `recordVideo` of Exchanges/connect (fresh user; keys pasted from env, fields blurred in the edit) and Devices/pairing.
5. Afterwards: sell back the BTC on Binance Demo, reduce-only close on Bybit Demo (cancels the stop), `check-flat.ts` must show 0 positions / 0 open orders on all demo accounts.

## Honesty rules
- Every glasses frame is a real simulator frame; every companion frame is a real recording. No fills or balances typed in.
- Real demo orders are labelled DEMO on screen; simulated ones say SIMULATED. Mock/static Coinbase responses are never shown as fills.
- OKX: shown only as the standard connect card with the caption *not tested from India*.
