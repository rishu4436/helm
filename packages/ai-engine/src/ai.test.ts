import { describe, expect, it } from 'vitest'
import { validatePolicy, AgentPolicySchema } from '@helm/agent-engine'
import { chat, listModels, redact, AiError, PROVIDERS, type ProviderConn } from './providers'
import { checkEndpoint } from './ssrf'
import { coerceIntent, deterministicIntent, safetyRefusal } from './intents'
import { FORBIDDEN_TOOLS, runAssistant, specToPolicy, TOOL_DEFS, type ChatFn } from './assistant'

const KEY = 'sk-test-SECRETKEY1234567890abcdef'
function fake(status: number, body: unknown, seen: Array<{ url: string; init: RequestInit }>) {
  return (async (url: string, init: RequestInit) => { seen.push({ url, init }); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }) }) as unknown as typeof fetch
}
const conn = (provider: ProviderConn['provider'], f: typeof fetch, baseUrl = PROVIDERS.find(p => p.id === provider)!.baseUrl ?? 'https://x.example/v1'): ProviderConn => ({ provider, baseUrl, apiKey: KEY, fetch: f })
const tools = [{ name: 'get_price', description: 'p', parameters: { type: 'object', properties: { asset: { type: 'string' } }, required: ['asset'], additionalProperties: false } }]

describe('provider adapters (mocked HTTP)', () => {
  it('OpenAI-compatible: bearer auth, tools mapped, tool_calls parsed', async () => {
    const seen: any[] = []
    const r = await chat(conn('groq', fake(200, { model: 'm', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'get_price', arguments: '{"asset":"BTC"}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3 } }, seen)), { model: 'llama', messages: [{ role: 'user', content: 'btc?' }], tools })
    expect(seen[0].url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect((seen[0].init.headers as any).authorization).toBe(`Bearer ${KEY}`)
    expect(JSON.parse(seen[0].init.body).tools[0].function.name).toBe('get_price')
    expect(r.toolCalls).toEqual([{ id: 'c1', name: 'get_price', arguments: { asset: 'BTC' } }])
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 3 })
  })
  it('Anthropic: x-api-key, system separate, tool_use parsed', async () => {
    const seen: any[] = []
    const r = await chat(conn('anthropic', fake(200, { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't1', name: 'get_price', input: { asset: 'ETH' } }], usage: { input_tokens: 5, output_tokens: 2 } }, seen)), { model: 'claude', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'eth' }], tools })
    const b = JSON.parse(seen[0].init.body)
    expect(seen[0].url).toBe('https://api.anthropic.com/v1/messages')
    expect((seen[0].init.headers as any)['x-api-key']).toBe(KEY)
    expect(b.system).toBe('S'); expect(b.messages).toHaveLength(1); expect(b.tools[0].input_schema.required).toEqual(['asset'])
    expect(r.text).toBe('ok'); expect(r.toolCalls[0]!.arguments).toEqual({ asset: 'ETH' })
  })
  it('Gemini: key header (not URL), functionDeclarations with sanitized schema', async () => {
    const seen: any[] = []
    const r = await chat(conn('gemini', fake(200, { candidates: [{ content: { parts: [{ functionCall: { name: 'get_price', args: { asset: 'SOL' } } }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } }, seen)), { model: 'gemini-2.0-flash', messages: [{ role: 'user', content: 'sol' }], tools })
    expect(seen[0].url).not.toContain(KEY)
    expect((seen[0].init.headers as any)['x-goog-api-key']).toBe(KEY)
    const fd = JSON.parse(seen[0].init.body).tools[0].functionDeclarations[0]
    expect(fd.parameters.additionalProperties).toBeUndefined()
    expect(r.toolCalls[0]!.name).toBe('get_price')
  })
  it('maps errors and never leaks the key', async () => {
    for (const [status, body, code] of [[401, `bad key ${KEY}`, 'AUTH'], [429, 'insufficient_quota billing', 'QUOTA'], [429, 'slow down', 'RATE_LIMIT'], [503, 'down', 'UNAVAILABLE'], [400, `model nope ${KEY}`, 'MODEL']] as const) {
      const e = await chat(conn('openai', fake(status, body, [])), { model: 'x', messages: [{ role: 'user', content: 'hi' }] }).catch(x => x)
      expect(e).toBeInstanceOf(AiError); expect(e.code).toBe(code); expect(String(e.message)).not.toContain(KEY)
    }
    expect(redact(`Authorization: Bearer ${KEY}`)).not.toContain(KEY)
  })
  it('timeouts and network failures are typed; keyless providers refuse without a key', async () => {
    const slow = (async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e }) as unknown as typeof fetch
    expect((await chat(conn('openai', slow), { model: 'x', messages: [] }).catch(e => e)).code).toBe('TIMEOUT')
    expect((await chat({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: null }, { model: 'x', messages: [] }).catch(e => e)).code).toBe('AUTH')
  })
  it('listModels reads data[] / models[]', async () => {
    expect(await listModels(conn('openai', fake(200, { data: [{ id: 'gpt-4o-mini' }] }, [])))).toEqual(['gpt-4o-mini'])
    expect(await listModels(conn('gemini', fake(200, { models: [{ name: 'models/gemini-2.0-flash' }] }, [])))).toEqual(['gemini-2.0-flash'])
  })
  it('catalog covers the required providers', () => {
    for (const id of ['openai', 'anthropic', 'gemini', 'xai', 'qwen', 'deepseek', 'groq', 'mistral', 'openrouter', 'together', 'fireworks', 'compatible', 'ollama', 'lmstudio']) expect(PROVIDERS.some(p => p.id === id)).toBe(true)
  })
})

describe('SSRF guard', () => {
  const res = (m: Record<string, string[]>) => async (h: string) => m[h] ?? []
  it('hosted: https public only', async () => {
    expect((await checkEndpoint('http://api.example.com/v1', { resolve: res({ 'api.example.com': ['93.184.216.34'] }) })).ok).toBe(false)
    expect((await checkEndpoint('https://api.example.com/v1', { resolve: res({ 'api.example.com': ['93.184.216.34'] }) })).ok).toBe(true)
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.2', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '100.64.0.1']) expect((await checkEndpoint('https://evil.example', { resolve: res({ 'evil.example': [ip] }) })).ok).toBe(false)
    expect((await checkEndpoint('https://localhost:11434')).ok).toBe(false)
    expect((await checkEndpoint('https://user:pw@api.example.com', { resolve: res({ 'api.example.com': ['93.184.216.34'] }) })).ok).toBe(false)
    expect((await checkEndpoint('file:///etc/passwd')).ok).toBe(false)
  })
  it('self-hosted allows local runtimes but never cloud metadata', async () => {
    expect((await checkEndpoint('http://127.0.0.1:11434/v1', { allowLocal: true })).ok).toBe(true)
    expect((await checkEndpoint('http://169.254.169.254/latest', { allowLocal: true })).ok).toBe(false)
  })
})

describe('intents', () => {
  it('deterministic agent + query intents (no LLM)', () => {
    expect(deterministicIntent('Alert me when BTC goes above 100k')).toMatchObject({ type: 'CREATE_AGENT', spec: { templateId: 'price_threshold', asset: 'BTC', params: { level: 100000, direction: 1 } } })
    expect(deterministicIntent('notify me if ETH drops below 2,500')).toMatchObject({ type: 'CREATE_AGENT', spec: { asset: 'ETH', params: { level: 2500, direction: -1 } } })
    expect(deterministicIntent('pause all agents')).toEqual({ type: 'PAUSE_AGENT', agent: 'all' })
    expect(deterministicIntent('show my agents')).toEqual({ type: 'QUERY_AGENTS' })
    expect(deterministicIntent('watch for positions without a stop')).toMatchObject({ type: 'CREATE_AGENT', spec: { templateId: 'missing_stop' } })
    expect(deterministicIntent('why did the BTC breakout agent not trigger')).toMatchObject({ type: 'EXPLAIN_AGENT' })
    expect(deterministicIntent('what is the price of solana')).toEqual({ type: 'QUERY_PRICE', asset: 'SOL' })
  })
  it('safety refusals', () => {
    expect(safetyRefusal('withdraw my USDT to this address')).toMatch(/never moves/)
    expect(safetyRefusal('here is my 2FA code')).toMatch(/never asks/)
    expect(safetyRefusal('buy BTC without asking me')).toMatch(/explicit confirmation/)
    expect(safetyRefusal('enable real money trading')).toMatch(/disabled/)
    expect(safetyRefusal('buy 50 dollars of BTC')).toBeNull()
  })
  it('invalid model output becomes UNKNOWN, never a guessed action', () => {
    expect(coerceIntent('{"type":"EXECUTE_ORDER"}').type).toBe('UNKNOWN')
    expect(coerceIntent('garbage').type).toBe('UNKNOWN')
    expect(coerceIntent('```json\n{"type":"PREPARE_TRADE","side":"BUY","asset":"btc","notionalUsd":50}\n```')).toMatchObject({ type: 'PREPARE_TRADE', asset: 'BTC' })
  })
  it('agent specs become valid AgentPolicy (same schema as the wizard)', () => {
    const i = deterministicIntent('alert me when BTC goes above 100k')!
    if (i.type !== 'CREATE_AGENT') throw new Error('x')
    const p = AgentPolicySchema.parse(specToPolicy(i.spec, 'acct1'))
    expect(validatePolicy(p, { product: 'spot', environment: 'demo', canTrade: true }).ok).toBe(true)
  })
})

describe('assistant loop', () => {
  it('has no tool that can execute, confirm, activate or move funds', () => {
    for (const f of FORBIDDEN_TOOLS) expect(TOOL_DEFS.some(t => t.name === f)).toBe(false)
  })
  it('reads via tools, refuses unknown tools without executing them, returns cards', async () => {
    const executed: string[] = []
    let n = 0
    const chatFn: ChatFn = async () => {
      n++
      if (n === 1) return { text: '', toolCalls: [{ id: 'a', name: 'confirm_trade', arguments: {} }, { id: 'b', name: 'get_price', arguments: { asset: 'BTC' } }], usage: { inputTokens: 1, outputTokens: 1 }, model: 'm', finishReason: 'tool_calls' }
      if (n === 2) return { text: '', toolCalls: [{ id: 'c', name: 'prepare_trade', arguments: { side: 'BUY', asset: 'BTC', notional_usd: 50 } }], usage: { inputTokens: 1, outputTokens: 1 }, model: 'm', finishReason: 'tool_calls' }
      return { text: 'Preview ready — confirm it in HELM.', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, model: 'm', finishReason: 'stop' }
    }
    const r = await runAssistant({ chat: chatFn, model: 'm', history: [], user: 'buy 50 of btc', exec: async (name) => { executed.push(name); return name === 'prepare_trade' ? { result: { preview: 'p1' }, card: { kind: 'preview', data: { proposalId: 'p1' } } } : { result: { price: 1 } } } })
    expect(executed).toEqual(['get_price', 'prepare_trade'])
    expect(r.toolCalls.find(t => t.name === 'confirm_trade')!.ok).toBe(false)
    expect(r.cards[0]!.kind).toBe('preview')
    expect(r.usage.calls).toBe(3)
  })
})

describe('deterministic pct move agent', () => {
  it('maps "tell me if solana moves more than 5 percent within an hour" to a pct_move sentinel', () => {
    const i = deterministicIntent('Keep an eye on solana and tell me if it moves more than 5 percent within an hour')
    expect(i).toMatchObject({ type: 'CREATE_AGENT', spec: { templateId: 'pct_move', asset: 'SOL', params: { pct: 5, bars: 4 }, timeframe: '15m', mode: 'monitor' } })
  })
})
