# Demo plan — HELM Agents + Intelligence (spec §47)

No video has been recorded (by instruction). This is the shot plan and what is ready for each part. Use only Demo/Paper/SIMULATED
accounts. Do not use fabricated conversations or scripted results as proof of AI.

| Part / step | How to show it | Ready? |
|---|---|---|
| **1 · Setup** — open site, sign in, connect a genuine Demo account (masked), pair G2 simulator, Agent Studio → BTC breakout agent, trigger, size + protective stop, activate | Companion → Exchanges (Bybit/Binance Demo keys, shown masked) → Devices pairing code → Agent Studio wizard (template "Price breakout", approval mode, size, stop %) → review summary → Activate (explicit approval) | Yes — local stack with the owner's Demo keys; hosted preview with SIMULATED accounts or the viewer's own Demo keys |
| **2 · Persistent monitoring** — close the browser; worker continues; heartbeat + evaluation history; qualifying condition or labelled replay; event; notification | Close the tab, show `/v1/agents/worker/health` (fresh heartbeat), reopen → agent detail → evaluation history with traces → proposal + in-app notification. For a predictable trigger use a level just below market (real condition) or **Try HELM Basic replay** (labelled REPLAY) | Yes (evidence: `evidence/agents/acceptance-run.json`, `hosted-agents-*.png`) |
| **3 · G2 execution** — simulator → triggered condition → opportunity → fresh preview → Shield → confirm → Demo order → reconcile → protection → receipt | Even Hub simulator: Home "Agents · 1 to review" → opportunity → fresh preview → review (Shield verdict) → Confirm → receipt. On a Demo exchange account the receipt shows the reconciled fill and PROTECTED once the stop is listed | Yes on SIMULATED in the simulator (flow 09 PASS). Real Demo order via an agent proposal verified from the API (Binance Demo FILLED, then flattened). **Do not touch** the open Bybit Demo BTCUSDT long 0.002 + stop kept for the video |
| **4 · BYOK intelligence** — AI settings → provider → masked key → test → model → activate → Ask HELM: portfolio question, why did the agent trigger, create/modify agent, follow-up, G2 conversation | Settings → AI Intelligence wizard → Ask HELM. On G2: Ask HELM by voice (flow 10) | **Live only with a real model:** verified with local Ollama `qwen2.5:1.5b` on a self-hosted install (`evidence/companion/ask-helm-ollama.png`, `docs/evidence/ollama-live.json`). A cloud provider needs the presenter's **own** key; if none is available, show the provider architecture and state that cloud verification is pending |

## Checklist before recording
1. `bash scripts/dev-up.sh`; start the API with `HELM_AGENT_WORKER=inline` (and `HELM_AI_ALLOW_LOCAL=1` only if showing Ollama locally); `ollama serve`.
2. `curl localhost:4000/health/worker` → HEALTHY.
3. Glasses: `pnpm dev:glasses`, then the simulator with `--automation-port 9898`.
4. Confirm the screen shows **DEMO / SIMULATED** labels and no secret is visible (keys masked).
