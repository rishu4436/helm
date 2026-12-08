/**
 * HELM Intelligence — model-agnostic BYOK provider layer.
 * Every call uses the USER'S OWN credentials (or their own local model). HELM never ships a developer key.
 * Three wire protocols cover the catalog: OpenAI-compatible chat/completions, Anthropic Messages, Gemini generateContent.
 * Keys are passed in per call and never logged; errors are redacted before they leave this module.
 */
import { readCapped } from './ssrf'
export type ProviderId =
  | 'openai' | 'anthropic' | 'gemini' | 'xai' | 'qwen' | 'deepseek' | 'groq' | 'mistral' | 'openrouter' | 'together' | 'fireworks'
  | 'compatible' | 'ollama' | 'lmstudio'
export type Protocol = 'openai' | 'anthropic' | 'gemini'

export interface ProviderInfo {
  id: ProviderId
  name: string
  protocol: Protocol
  baseUrl: string | null
  /** Needs an API key (local runtimes usually do not). */
  needsKey: boolean
  /** User supplies the base URL (compatible endpoint / self-hosted). */
  customUrl: boolean
  local: boolean
  suggestedModels: string[]
  tools: boolean
  /** OpenAI-style /audio/transcriptions available with the same key (BYOK speech-to-text). */
  stt: { url: string; model: string } | null
  keyHint: string
  docs: string
}

export const PROVIDERS: ProviderInfo[] = [
  { id: 'openai', name: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'], tools: true, stt: { url: 'https://api.openai.com/v1/audio/transcriptions', model: 'gpt-transcribe' }, keyHint: 'sk-…', docs: 'https://platform.openai.com/api-keys' },
  { id: 'anthropic', name: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['claude-3-5-haiku-latest', 'claude-sonnet-4-0'], tools: true, stt: null, keyHint: 'sk-ant-…', docs: 'https://console.anthropic.com/settings/keys' },
  { id: 'gemini', name: 'Google Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', needsKey: true, customUrl: false, local: false, suggestedModels: ['gemini-2.0-flash', 'gemini-1.5-flash'], tools: true, stt: null, keyHint: 'AIza…', docs: 'https://aistudio.google.com/app/apikey' },
  { id: 'xai', name: 'xAI', protocol: 'openai', baseUrl: 'https://api.x.ai/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['grok-3-mini', 'grok-3'], tools: true, stt: null, keyHint: 'xai-…', docs: 'https://console.x.ai' },
  { id: 'qwen', name: 'Qwen (Alibaba Model Studio)', protocol: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['qwen-plus', 'qwen-turbo', 'qwen-max'], tools: true, stt: null, keyHint: 'sk-…', docs: 'https://www.alibabacloud.com/help/en/model-studio/get-api-key' },
  { id: 'deepseek', name: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['deepseek-chat'], tools: true, stt: null, keyHint: 'sk-…', docs: 'https://platform.deepseek.com/api_keys' },
  { id: 'groq', name: 'Groq', protocol: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'], tools: true, stt: { url: 'https://api.groq.com/openai/v1/audio/transcriptions', model: 'whisper-large-v3-turbo' }, keyHint: 'gsk_…', docs: 'https://console.groq.com/keys' },
  { id: 'mistral', name: 'Mistral', protocol: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['mistral-small-latest', 'mistral-large-latest'], tools: true, stt: null, keyHint: '…', docs: 'https://console.mistral.ai/api-keys' },
  { id: 'openrouter', name: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-haiku', 'meta-llama/llama-3.3-70b-instruct'], tools: true, stt: null, keyHint: 'sk-or-…', docs: 'https://openrouter.ai/keys' },
  { id: 'together', name: 'Together AI', protocol: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'], tools: true, stt: null, keyHint: '…', docs: 'https://api.together.ai/settings/api-keys' },
  { id: 'fireworks', name: 'Fireworks AI', protocol: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', needsKey: true, customUrl: false, local: false, suggestedModels: ['accounts/fireworks/models/llama-v3p1-8b-instruct'], tools: true, stt: null, keyHint: 'fw_…', docs: 'https://fireworks.ai/account/api-keys' },
  { id: 'compatible', name: 'OpenAI-compatible endpoint', protocol: 'openai', baseUrl: null, needsKey: false, customUrl: true, local: false, suggestedModels: [], tools: true, stt: null, keyHint: 'optional', docs: 'Any server implementing POST {base}/chat/completions' },
  { id: 'ollama', name: 'Ollama (local)', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', needsKey: false, customUrl: true, local: true, suggestedModels: ['qwen2.5:1.5b', 'llama3.2:3b', 'qwen2.5:7b'], tools: true, stt: null, keyHint: 'not needed', docs: 'https://ollama.com — self-hosted HELM only' },
  { id: 'lmstudio', name: 'LM Studio (local)', protocol: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', needsKey: false, customUrl: true, local: true, suggestedModels: [], tools: true, stt: null, keyHint: 'not needed', docs: 'https://lmstudio.ai — self-hosted HELM only' },
]
export const providerInfo = (id: string): ProviderInfo | undefined => PROVIDERS.find(p => p.id === id)

// ---------------- unified chat types ----------------
export interface ChatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCallId?: string; toolCalls?: ToolCall[]; name?: string }
export interface ToolDef { name: string; description: string; parameters: Record<string, unknown> }
export interface ToolCall { id: string; name: string; arguments: Record<string, unknown> }
export interface ChatRequest { model: string; messages: ChatMessage[]; tools?: ToolDef[]; json?: boolean; jsonSchema?: Record<string, unknown>; maxTokens?: number; temperature?: number; timeoutMs?: number }
export interface ChatResult { text: string; toolCalls: ToolCall[]; usage: { inputTokens: number; outputTokens: number }; model: string; finishReason: string | null }
export interface ProviderConn { provider: ProviderId; baseUrl: string; apiKey: string | null; fetch?: typeof fetch }

export class AiError extends Error {
  constructor(readonly code: 'AUTH' | 'RATE_LIMIT' | 'QUOTA' | 'MODEL' | 'TIMEOUT' | 'NETWORK' | 'BAD_RESPONSE' | 'BLOCKED' | 'UNAVAILABLE' | 'BUDGET' | 'EGRESS_BLOCKED', message: string, readonly status?: number) { super(message) }
}
/** Never let a key (or anything key-shaped) escape in an error message or log line. */
export function redact(s: string, secrets: Array<string | null | undefined> = []): string {
  let out = s
  for (const k of secrets) if (k && k.length >= 6) out = out.split(k).join('[REDACTED]')
  return out.replace(/(sk|gsk|xai|fw|AIza|sk-ant|sk-or)[-_A-Za-z0-9]{12,}/g, '[REDACTED]').replace(/Bearer\s+[A-Za-z0-9._\-]{8,}/g, 'Bearer [REDACTED]').slice(0, 300)
}
const statusErr = (status: number, body: string, key: string | null): AiError => {
  const msg = redact(body, [key])
  if (status === 401 || status === 403) return new AiError('AUTH', 'The provider rejected the API key (401/403). Check the key and its permissions.', status)
  if (status === 429) return /quota|billing|credit|insufficient/i.test(body) ? new AiError('QUOTA', 'Your provider account is out of quota or credit.', status) : new AiError('RATE_LIMIT', 'The provider is rate-limiting requests. Try again shortly.', status)
  if (status === 404 || (status === 400 && /model/i.test(body))) return new AiError('MODEL', `The model is not available for this key: ${msg}`, status)
  if (status >= 500) return new AiError('UNAVAILABLE', `The provider is unavailable (HTTP ${status}).`, status)
  return new AiError('BAD_RESPONSE', `Provider error HTTP ${status}: ${msg}`, status)
}

function netErr(e: unknown, timeoutMs: number, key: string | null): AiError {
  const name = (e as Error).name
  if (name === 'TimeoutError' || name === 'AbortError') return new AiError('TIMEOUT', `The provider did not answer within ${Math.round(timeoutMs / 1000)}s.`)
  if (name === 'ResponseTooLarge') return new AiError('BAD_RESPONSE', 'The provider response was too large and was discarded.')
  if (name === 'EgressBlocked') return new AiError('EGRESS_BLOCKED', `Blocked by HELM network policy: ${redact((e as Error).message, [key])}`)
  return new AiError('NETWORK', `Could not reach the provider: ${redact((e as Error).message, [key])}`)
}

async function post(conn: ProviderConn, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<any> {
  const f = conn.fetch ?? fetch
  let r: Response
  try {
    r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
  } catch (e) { throw netErr(e, timeoutMs, conn.apiKey) }
  let text: string
  try { text = await readCapped(r) } catch (e) { throw netErr(e, timeoutMs, conn.apiKey) }
  if (!r.ok) throw statusErr(r.status, text, conn.apiKey)
  try { return JSON.parse(text) } catch { throw new AiError('BAD_RESPONSE', 'The provider returned a non-JSON response.') }
}
const parseArgs = (s: unknown): Record<string, unknown> => {
  if (s && typeof s === 'object') return s as Record<string, unknown>
  try { const v = JSON.parse(String(s ?? '{}')); return v && typeof v === 'object' ? v : {} } catch { return {} }
}

// ---------------- OpenAI-compatible ----------------
async function chatOpenAI(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  const headers: Record<string, string> = {}
  if (conn.apiKey) headers.authorization = `Bearer ${conn.apiKey}`
  if (conn.provider === 'openrouter') { headers['HTTP-Referer'] = 'https://helm-silk-rho.vercel.app'; headers['X-Title'] = 'HELM' }
  const messages = req.messages.map(m => m.role === 'tool' ? { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
    : m.role === 'assistant' && m.toolCalls?.length ? { role: 'assistant', content: m.content || null, tool_calls: m.toolCalls.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments) } })) }
    : { role: m.role, content: m.content })
  const body: Record<string, unknown> = { model: req.model, messages, max_tokens: req.maxTokens ?? 800, temperature: req.temperature ?? 0.1 }
  if (req.tools?.length) { body.tools = req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })); body.tool_choice = 'auto' }
  if (req.json && !req.tools?.length) {
    body.response_format = conn.provider === 'ollama' && req.jsonSchema
      ? { type: 'json_schema', json_schema: { name: 'helm_response', schema: req.jsonSchema, strict: true } }
      : { type: 'json_object' }
  }
  const j = await post(conn, `${conn.baseUrl.replace(/\/$/, '')}/chat/completions`, headers, body, req.timeoutMs ?? 30_000)
  const c = j?.choices?.[0]
  if (!c) throw new AiError('BAD_RESPONSE', 'The provider returned no choices.')
  return {
    text: typeof c.message?.content === 'string' ? c.message.content : '',
    toolCalls: (c.message?.tool_calls ?? []).map((t: any, i: number) => ({ id: String(t.id ?? `call_${i}`), name: String(t.function?.name ?? ''), arguments: parseArgs(t.function?.arguments) })),
    usage: { inputTokens: Number(j.usage?.prompt_tokens ?? 0), outputTokens: Number(j.usage?.completion_tokens ?? 0) }, model: String(j.model ?? req.model), finishReason: c.finish_reason ?? null,
  }
}

// ---------------- Anthropic Messages ----------------
async function chatAnthropic(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  const system = req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
  const messages: any[] = []
  for (const m of req.messages) {
    if (m.role === 'system') continue
    if (m.role === 'tool') { messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }] }); continue }
    if (m.role === 'assistant' && m.toolCalls?.length) { messages.push({ role: 'assistant', content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...m.toolCalls.map(t => ({ type: 'tool_use', id: t.id, name: t.name, input: t.arguments }))] }); continue }
    messages.push({ role: m.role, content: m.content })
  }
  const body: Record<string, unknown> = { model: req.model, max_tokens: req.maxTokens ?? 800, temperature: req.temperature ?? 0.1, messages, ...(system ? { system } : {}) }
  if (req.tools?.length) body.tools = req.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }))
  const j = await post(conn, `${conn.baseUrl.replace(/\/$/, '')}/messages`, { 'x-api-key': conn.apiKey ?? '', 'anthropic-version': '2023-06-01' }, body, req.timeoutMs ?? 30_000)
  const blocks: any[] = Array.isArray(j?.content) ? j.content : []
  return {
    text: blocks.filter(b => b.type === 'text').map(b => b.text).join(''),
    toolCalls: blocks.filter(b => b.type === 'tool_use').map(b => ({ id: String(b.id), name: String(b.name), arguments: parseArgs(b.input) })),
    usage: { inputTokens: Number(j.usage?.input_tokens ?? 0), outputTokens: Number(j.usage?.output_tokens ?? 0) }, model: String(j.model ?? req.model), finishReason: j.stop_reason ?? null,
  }
}

// ---------------- Gemini generateContent ----------------
/** Gemini accepts an OpenAPI subset: strip keywords it rejects. */
function geminiSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(geminiSchema)
  if (!s || typeof s !== 'object') return s
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(s)) if (!['additionalProperties', '$schema', 'default', 'examples'].includes(k)) out[k] = geminiSchema(v)
  return out
}
async function chatGemini(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  const system = req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n')
  const contents: any[] = []
  for (const m of req.messages) {
    if (m.role === 'system') continue
    if (m.role === 'tool') { contents.push({ role: 'user', parts: [{ functionResponse: { name: m.name ?? 'tool', response: { content: m.content } } }] }); continue }
    if (m.role === 'assistant' && m.toolCalls?.length) { contents.push({ role: 'model', parts: m.toolCalls.map(t => ({ functionCall: { name: t.name, args: t.arguments } })) }); continue }
    contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })
  }
  const body: Record<string, unknown> = { contents, generationConfig: { maxOutputTokens: req.maxTokens ?? 800, temperature: req.temperature ?? 0.1, ...(req.json && !req.tools?.length ? { responseMimeType: 'application/json' } : {}) } }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  if (req.tools?.length) body.tools = [{ functionDeclarations: req.tools.map(t => ({ name: t.name, description: t.description, parameters: geminiSchema(t.parameters) })) }]
  const url = `${conn.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(req.model)}:generateContent`
  const j = await post(conn, url, { 'x-goog-api-key': conn.apiKey ?? '' }, body, req.timeoutMs ?? 30_000)
  const cand = j?.candidates?.[0]
  if (!cand) throw new AiError(j?.promptFeedback?.blockReason ? 'BLOCKED' : 'BAD_RESPONSE', j?.promptFeedback?.blockReason ? `The provider blocked the request (${j.promptFeedback.blockReason}).` : 'The provider returned no candidates.')
  const parts: any[] = cand.content?.parts ?? []
  return {
    text: parts.filter(p => typeof p.text === 'string').map(p => p.text).join(''),
    toolCalls: parts.filter(p => p.functionCall).map((p, i) => ({ id: `gem_${i}`, name: String(p.functionCall.name), arguments: parseArgs(p.functionCall.args) })),
    usage: { inputTokens: Number(j.usageMetadata?.promptTokenCount ?? 0), outputTokens: Number(j.usageMetadata?.candidatesTokenCount ?? 0) }, model: req.model, finishReason: cand.finishReason ?? null,
  }
}

export async function chat(conn: ProviderConn, req: ChatRequest): Promise<ChatResult> {
  const info = providerInfo(conn.provider)
  if (!info) throw new AiError('MODEL', `Unknown provider ${conn.provider}`)
  if (info.needsKey && !conn.apiKey) throw new AiError('AUTH', `${info.name} needs your API key`)
  return info.protocol === 'anthropic' ? chatAnthropic(conn, req) : info.protocol === 'gemini' ? chatGemini(conn, req) : chatOpenAI(conn, req)
}

/** Lists models the key can use (best effort; never required for chat). */
export async function listModels(conn: ProviderConn, timeoutMs = 10_000): Promise<string[]> {
  const info = providerInfo(conn.provider)
  if (!info) return []
  const f = conn.fetch ?? fetch
  const base = conn.baseUrl.replace(/\/$/, '')
  const [url, headers]: [string, Record<string, string>] = info.protocol === 'anthropic' ? [`${base}/models`, { 'x-api-key': conn.apiKey ?? '', 'anthropic-version': '2023-06-01' }]
    : info.protocol === 'gemini' ? [`${base}/models`, { 'x-goog-api-key': conn.apiKey ?? '' }]
    : [`${base}/models`, conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}]
  let r: Response
  try { r = await f(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }) } catch (e) { throw netErr(e, timeoutMs, conn.apiKey) }
  let text: string
  try { text = await readCapped(r) } catch (e) { throw netErr(e, timeoutMs, conn.apiKey) }
  if (!r.ok) throw statusErr(r.status, text, conn.apiKey)
  let j: any; try { j = JSON.parse(text) } catch { return [] }
  const rows: any[] = j.data ?? j.models ?? []
  return rows.map(m => String(m.id ?? m.name ?? '').replace(/^models\//, '')).filter(Boolean).slice(0, 200)
}
