# Speech-to-text (local, open source, no paid key)

G2 streams 16 kHz mono PCM16 from its microphones (`audioControl`). The glasses never recognise speech; the HELM API does.

| Provider (`HELM_STT_PROVIDER`) | What it is | Label shown on glasses |
|---|---|---|
| `local` (default in .env.example) | Multilingual faster-whisper `base` in a local CPU sidecar. Set `HELM_STT_LANGUAGE=en` to force English or leave it unset for language detection. | Recognized speech or no speech detected |
| `none` or local service unavailable | Typed input, or an opted-in user transcription provider if configured | Retry or type |
| `whisper` | An operator-configured OpenAI-compatible HTTP provider using `HELM_STT_API_KEY` | Recognized speech or provider recovery |

HELM application routes only accept real transcription services. Scripted adapters and synthetic audio fixtures are for isolated tests.

Every transcript still goes through the deterministic parser → account resolver → preview → explicit confirm. Speech never places an order by itself.

## Run
```
pnpm stt:setup     # venv in ~/.cache/helm by default, plus model download
pnpm stt:serve     # 127.0.0.1:8178
pnpm stt:fixtures  # regenerate spoken WAVs with local Kokoro TTS (tests/fixtures/voice)
pnpm check:stt     # end-to-end through POST /v1/voice/command → evidence/stt-local/
```

## Measured (2026-11-24, 8-vCPU Xeon box)
- 6 Kokoro-spoken commands (4 voices) transcribed correctly; ~0.3–0.8 s per 1.5–4.3 s clip; model load 0.6 s.
- Silence (2 s of zeros) → empty transcript → `not_understood`.
- **int8 was not usable on this CPU**: same audio, 25 runs → 4–9 distinct outputs incl. garbage; `float32` → 25/25 identical. Default is therefore `HELM_STT_COMPUTE=float32`; inference is serialized with a lock.
- Limits: tested on synthetic (TTS) speech only, not on a real human voice through the G2 microphones or the simulator's mic. English only (`base.en`). The initial prompt lists tickers/venues to bias spelling; it cannot add words that were not spoken.
