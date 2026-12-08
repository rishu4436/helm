# Voice architecture

```
G2 microphones ──16 kHz PCM16──► glasses app (Even Hub WebView)
                                   │  trading command  → POST /v1/voice/command  (device token)
                                   │  Ask HELM question → POST /v1/ai/voice      (device token)
                                   ▼
                              HELM API ── STT chain ──►  1. user's opted-in OpenAI or Groq transcription
                                   │                      2. server STT: local multilingual faster-whisper base, if configured
                                   │                      3. prompt for typed input if speech recognition is unavailable
                                   ▼
                     transcript → safety refusal → deterministic parser / Ask HELM hybrid turn
                                   ▼
                     preview card / answer / agent draft → glasses show it → user confirms with a deliberate tap
```

- The glasses never recognise speech and never hold keys; audio is sent to the HELM API only.
- Speech never places an order: every transcript goes through the parser → account resolver → **fresh preview** → explicit confirm.
- Ask HELM voice keeps conversation context (`conversationId`) for follow-ups ("and ETH?"); agent drafts spoken on G2 are saved
  through `POST /v1/ai/agent-drafts` (device-safe) and approved on the glasses with the same validation summary as the wizard.
- The HELM 2.0 runtime excludes scripted STT from application routes. The test adapter remains available to isolated tests.
- The G2 listens on the SDK long-press event and processes audio on release. It cancels on backgrounding or double-tap. Tap to start and tap to finish remain available from the Ask HELM menu.
- Recordings are capped at 12 seconds. The Ask HELM voice route consumes raw audio for transcription in memory. Conversation transcripts are stored with the conversation, which is scoped to the authenticated user and paired device.

## Verification status
- Local faster-whisper on synthetic speech (Kokoro TTS fixtures): verified (see `STT.md`).
- Official Even Hub simulator: flow 10 (spoken portfolio question → answer; spoken "alert me if ETH drops 3 %" → agent draft →
  approve → running) PASS via the structured path (no AI key), with synthetic Kokoro WAV fixtures played into the simulator microphone and transcribed by local faster-whisper (`evidence/agents/simulator/run-log-10-ask-helm.json`).
- BYO-key cloud STT: implemented and mocked-tested; **not live-verified** (no developer key by policy).
- Genuine human speech and physical G2 hardware: **NOT RUN**.
