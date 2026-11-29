# HELM Intelligence — bring your own key (BYOK)

HELM Intelligence is **optional**. Agents, trading, voice commands and the whole companion work with no AI connected
(deterministic parsers and the structured Ask HELM path). The application owner provides **no** shared LLM key and pays
for no model usage: each user connects their own provider key, and their usage is billed by their provider to them.

## Connecting (Settings → AI Intelligence)
5-step wizard: **Provider → Key / endpoint → Model → Test → Review & limits**.
1. Pick a provider (see `AI-PROVIDERS.md`). Each card links to where you create a key.
2. Paste the key (and, for an OpenAI-compatible server, its https base URL). The key is sent once over HTTPS to the HELM API and never returned.
3. Choose a model (HELM lists the provider's models when the provider supports `/models`, otherwise suggested models).
4. **Test** sends a tiny request; the result (OK / auth error / model not found / quota / timeout) is shown with a mapped, redacted message.
5. Set daily limits (requests default 200/day, tokens 200 000/day, max 600 tokens per reply), optional "use this key for speech-to-text", default / fallback order.

You can add several connections; the default is tried first, then other enabled connections (**provider fallback**), then the
deterministic path. Revoke deletes the sealed key immediately (`DELETE /v1/ai/configs/:id`).

## How keys are stored
- Sealed with **AES-256-GCM** (`@helm/security` `seal/unseal`) using the server's `HELM_CREDENTIAL_KEY`, with additional
  authenticated data `ai:<userId>:<configId>` so a sealed blob cannot be moved to another user or connection.
- Only a hint (first 3 + last 4 characters, or •••• for short keys) is stored in clear for display. Keys are never logged (`apiKey` and auth headers are redacted by the
  logger), never returned by any route, never sent to the browser or glasses, never committed.
- Decrypted only in memory, per request, on the API server, to call that user's provider.

## Cost controls
- Daily request and token limits per connection are checked **before** each call (`AiUsage` per user/connection/day); when
  exceeded, HELM answers deterministically and says the AI limit was reached.
- `maxTokensPerReply` caps each completion. Tool loops are bounded (few rounds). Usage is visible at `GET /v1/ai/usage` and in Settings.
- Deterministic intents (prices, portfolio, alerts, simple orders, pct-move agents) never call the LLM at all.

## Speech-to-text with your key
If the connection's provider offers transcription (OpenAI `whisper-1`, Groq `whisper-large-v3-turbo`) and "use for STT" is on,
spoken G2 / companion commands are transcribed with the user's key. Otherwise HELM uses its configured STT (self-hosted
faster-whisper locally; the free hosted preview has no STT server and falls back to typed input / labelled test transcripts).

## Local models (self-hosted only)
Ollama and LM Studio appear only when the server sets `HELM_AI_ALLOW_LOCAL=1` (a single-owner self-hosted install). Public
servers refuse loopback/private endpoints (`AI_LOCAL_DISABLED`). Verified live: Ollama `qwen2.5:1.5b` on this box (`docs/evidence/ollama-live.json`).
