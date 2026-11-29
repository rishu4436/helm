# Supported AI providers

Catalog: `packages/ai-engine/src/providers.ts`. Three wire protocols: OpenAI-compatible chat completions, Anthropic Messages,
Google Gemini `generateContent`. All support tool calling, which HELM uses for read-only tools and drafting.

| Provider | Protocol | Base URL | Suggested models | STT with same key | Live-verified here |
|---|---|---|---|---|---|
| OpenAI | openai | api.openai.com/v1 | gpt-4o-mini, gpt-4.1-mini, gpt-4o | whisper-1 | No (no developer key by policy) |
| Anthropic | anthropic | api.anthropic.com/v1 | claude-3-5-haiku-latest, claude-sonnet-4-0 | — | No |
| Google Gemini | gemini | generativelanguage.googleapis.com/v1beta | gemini-2.0-flash, gemini-1.5-flash | — | No |
| xAI | openai | api.x.ai/v1 | grok-3-mini, grok-3 | — | No |
| Qwen (Alibaba Model Studio) | openai | dashscope-intl.aliyuncs.com/compatible-mode/v1 | qwen-plus, qwen-turbo, qwen-max | — | No |
| DeepSeek | openai | api.deepseek.com/v1 | deepseek-chat | — | No |
| Groq | openai | api.groq.com/openai/v1 | llama-3.3-70b-versatile, llama-3.1-8b-instant | whisper-large-v3-turbo | No |
| Mistral | openai | api.mistral.ai/v1 | mistral-small-latest, mistral-large-latest | — | No |
| OpenRouter | openai | openrouter.ai/api/v1 | openai/gpt-4o-mini, … | — | No |
| Together AI | openai | api.together.xyz/v1 | Llama-3.3-70B-Instruct-Turbo | — | No |
| Fireworks AI | openai | api.fireworks.ai/inference/v1 | llama-v3p1-8b-instruct | — | No |
| OpenAI-compatible (custom https URL) | openai | user-provided | user-provided | — | Via Ollama's OpenAI-compatible API only |
| Ollama (self-hosted only) | openai | 127.0.0.1:11434/v1 | qwen2.5:1.5b, llama3.2:3b | — | **Yes — qwen2.5:1.5b, 6/6 live tests** |
| LM Studio (self-hosted only) | openai | 127.0.0.1:1234/v1 | — | — | No |

"Not live-verified" means the adapter is covered by mocked protocol tests (request shape, tool calls, error mapping and
redaction: `packages/ai-engine/src/ai.test.ts`) but has not been called with a real key, because HELM's rules forbid a
developer-funded key. A user's own key is needed to verify each cloud provider.

## Model guidance
Small local models (1–3 B) handle Q&A over tool results and simple agent drafting, but can invent ids; HELM constrains tool
arguments with enums, normalises template ids and validates every draft with the same validator as the wizard. Larger cloud
models are recommended for long multi-step conversations.
