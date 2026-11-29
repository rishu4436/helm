# Voice architecture

```
G2 microphones ──16 kHz PCM16──► glasses app (Even Hub WebView)
                                   │  trading command  → POST /v1/voice/command  (device token)
                                   │  Ask HELM question → POST /v1/ai/voice      (device token)
                                   ▼
                              HELM API ── STT chain ──►  1. user's own key (OpenAI whisper-1 / Groq whisper-large-v3-turbo) if enabled
                                   │                      2. server STT: local faster-whisper base.en sidecar (self-hosted)
                                   │                      3. labelled TEST STT fallback (scripted, never silent)
                                   ▼
                     transcript → safety refusal → deterministic parser / Ask HELM hybrid turn
                                   ▼
                     preview card / answer / agent draft → glasses show it → user confirms with a deliberate tap
```

- The glasses never recognise speech and never hold keys; audio is sent to the HELM API only.
- Speech never places an order: every transcript goes through the parser → account resolver → **fresh preview** → explicit confirm.
- Ask HELM voice keeps conversation context (`conversationId`) for follow-ups ("and ETH?"); agent drafts spoken on G2 are saved
  through `POST /v1/ai/agent-drafts` (device-safe) and approved on the glasses with the same validation summary as the wizard.
- Labels: a non-real transcript always says `TEST STT` / `FALLBACK`; the user sees what was heard before anything is prepared.
- Hosted free preview: no STT sidecar (no persistent CPU/RAM budget), so spoken input uses the user's BYO STT key if set,
  otherwise typed input / labelled TEST STT.

## Verification status
- Local faster-whisper on synthetic speech (Kokoro TTS fixtures): verified (see `STT.md`).
- Official Even Hub simulator: flow 10 (spoken portfolio question → answer; spoken "alert me if ETH drops 3 %" → agent draft →
  approve → running) PASS via the structured path (no AI key), with synthetic Kokoro WAV fixtures played into the simulator microphone and transcribed by local faster-whisper (`evidence/agents/simulator/run-log-10-ask-helm.json`).
- BYO-key cloud STT: implemented and mocked-tested; **not live-verified** (no developer key by policy).
- Genuine human speech and physical G2 hardware: **NOT RUN**.
