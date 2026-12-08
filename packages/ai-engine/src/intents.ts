/**
 * Structured HELM intents. The LLM (when configured) and the deterministic parser both produce this schema;
 * it is validated before anything uses it. No intent executes an order: PREPARE_* intents only build previews
 * that the user must confirm, and agent intents only produce drafts the user must approve.
 */
import { z } from 'zod'

const asset = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,12}$/)
const num = z.coerce.number().finite()
export const AgentSpecSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  category: z.enum(['sentinel', 'strategy', 'guardian', 'portfolio']),
  templateId: z.string().max(40),
  params: z.record(z.string(), z.union([z.number(), z.string()])).default({}),
  asset: asset.nullable().default(null),
  product: z.enum(['spot', 'perp']).default('spot'),
  timeframe: z.enum(['1m', '5m', '15m', '1h', '4h', '1d']).default('15m'),
  mode: z.enum(['monitor', 'advisory', 'approval', 'simulation']).default('monitor'),
  side: z.enum(['BUY', 'SELL']).optional(),
  notionalUsd: num.positive().max(1_000_000).optional(),
  stopLossPct: num.min(0.1).max(50).optional(),
  accountHint: z.string().max(40).optional(),
})
export type AgentSpec = z.infer<typeof AgentSpecSchema>

export const IntentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QUERY_PORTFOLIO'), accountHint: z.string().max(80).optional() }),
  z.object({ type: z.literal('QUERY_BALANCE'), accountHint: z.string().max(80).optional(), asset: asset.optional() }),
  z.object({ type: z.literal('QUERY_POSITIONS'), accountHint: z.string().max(40).optional() }),
  z.object({ type: z.literal('QUERY_PRICE'), asset }),
  z.object({ type: z.literal('QUERY_RISK') }),
  z.object({ type: z.literal('QUERY_AGENTS') }),
  z.object({ type: z.literal('QUERY_ACTIVITY') }),
  z.object({ type: z.literal('PREPARE_TRADE'), side: z.enum(['BUY', 'SELL']), asset, notionalUsd: num.positive().max(1_000_000).optional(), quantity: num.positive().optional(), product: z.enum(['spot', 'perp']).optional(), leverage: num.min(1).max(20).optional(), stopPct: num.min(0.1).max(50).optional(), limitPrice: num.positive().optional(), accountHint: z.string().max(40).optional() }),
  z.object({ type: z.literal('PREPARE_CLOSE'), asset, fraction: num.positive().max(1), side: z.enum(['LONG', 'SHORT']).optional(), accountHint: z.string().max(40).optional() }),
  z.object({ type: z.literal('PREPARE_PROTECT'), asset: asset.optional(), stopPct: num.min(0.1).max(50).optional(), stopPrice: num.positive().optional() }),
  z.object({ type: z.literal('CREATE_AGENT'), spec: AgentSpecSchema }),
  z.object({ type: z.literal('PAUSE_AGENT'), agent: z.string().max(60) }),
  z.object({ type: z.literal('RESUME_AGENT'), agent: z.string().max(60) }),
  z.object({ type: z.literal('EXPLAIN_AGENT'), agent: z.string().max(60) }),
  z.object({ type: z.literal('CLARIFY'), question: z.string().max(200), options: z.array(z.string().max(60)).max(6).default([]) }),
  z.object({ type: z.literal('ANSWER'), text: z.string().max(1200) }),
  z.object({ type: z.literal('UNKNOWN'), reason: z.string().max(200).default('Not understood') }),
])
export type HelmIntent = z.infer<typeof IntentSchema>

/** Requests HELM refuses regardless of parser: fund movement, credentials, real money, bypassing confirmation. */
export function safetyRefusal(text: string): string | null {
  const t = text.toLowerCase()
  if (/\b(withdraw|withdrawal|transfer (?:out|to)|send (?:my )?(?:btc|eth|usdt|crypto|funds)|move (?:my )?funds)\b/.test(t)) return 'HELM never moves or withdraws funds.'
  if (/\b(password|2fa|two[- ]factor|seed phrase|recovery phrase|private key|otp code)\b/.test(t)) return 'HELM never asks for or uses passwords, 2FA codes, recovery phrases or private keys.'
  if (/\b(real money|live trading|mainnet|real account)\b/.test(t) && /\b(enable|turn on|switch|use|trade)\b/.test(t)) return 'Real-money trading is disabled in HELM. Only demo, paper and simulated accounts are supported.'
  if (/\b(without (?:asking|confirm|confirmation)|auto[- ]?execute|skip (?:the )?confirm|don'?t ask)\b/.test(t)) return 'Every order needs your explicit confirmation on a fresh preview. HELM agents never auto-execute.'
  return null
}

const ASSETS: Record<string, string> = { bitcoin: 'BTC', btc: 'BTC', ether: 'ETH', ethereum: 'ETH', eth: 'ETH', solana: 'SOL', sol: 'SOL', bnb: 'BNB', xrp: 'XRP', doge: 'DOGE', dogecoin: 'DOGE', ada: 'ADA', cardano: 'ADA', avax: 'AVAX', link: 'LINK', ton: 'TON' }
const assetIn = (t: string): string | null => { for (const [k, v] of Object.entries(ASSETS)) if (new RegExp(`\\b${k}\\b`).test(t)) return v; return null }
const money = (s: string): number => { const m = s.replace(/[$,\s]/g, '').match(/^([\d.]+)(k|m)?$/i); if (!m) return NaN; return Number(m[1]) * (m[2]?.toLowerCase() === 'k' ? 1e3 : m[2]?.toLowerCase() === 'm' ? 1e6 : 1) }

/**
 * Deterministic agent / query intents (works with no LLM). Trade intents are handled by the existing
 * voice-engine parser; this returns null when it has nothing confident to say.
 */
export function deterministicIntent(text: string): HelmIntent | null {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim()
  if (!t) return null
  if (/\b(pause|stop|halt|disable) (all|every|my) agents?\b|\bpause all\b/.test(t)) return { type: 'PAUSE_AGENT', agent: 'all' }
  const pause = t.match(/\b(pause|stop) (?:the |my )?(.+?) agent\b/); if (pause) return { type: 'PAUSE_AGENT', agent: pause[2]!.slice(0, 60) }
  const resume = t.match(/\b(resume|restart|unpause|start) (?:the |my )?(.+?) agent\b/); if (resume) return { type: 'RESUME_AGENT', agent: resume[2]!.slice(0, 60) }
  const why = t.match(/\bwhy (?:did|didn't|did not|hasn't|has not) (?:the |my )?(.+?) agent\b/) ?? t.match(/\bexplain (?:the |my )?(.+?) agent\b/)
  if (why) return { type: 'EXPLAIN_AGENT', agent: why[1]!.slice(0, 60) }
  if (/\b(show|list|what are|status of|how are) (?:all )?(my )?agents?\b|^agents?$/.test(t)) return { type: 'QUERY_AGENTS' }
  const a = assetIn(t)
  // "alert me when BTC goes above 100k" / "notify me if ETH drops below 2,500"
  const lvl = t.match(/\b(?:alert|notify|tell|ping|warn) me (?:when|if) .*?\b(above|over|below|under|crosses above|crosses below|rises above|drops below|falls below|goes above|goes below)\s+\$?([\d,.]+\s?[km]?)\b/)
  if (lvl && a) {
    const above = /above|over/.test(lvl[1]!)
    const level = money(lvl[2]!)
    if (Number.isFinite(level) && level > 0) return { type: 'CREATE_AGENT', spec: { name: `${a} ${above ? 'above' : 'below'} ${lvl[2]!.trim()}`, category: 'sentinel', templateId: 'price_threshold', params: { level, direction: above ? 1 : -1 }, asset: a, product: 'spot', timeframe: '5m', mode: 'monitor' } }
  }
  const mv = t.match(/\b(?:moves?|jumps?|drops?|swings?|changes?|pumps?|dumps?)\s+(?:more than|over|by|at least)?\s*(\d+(?:\.\d+)?)\s?(?:%|percent)/)
  if (mv && a && /\b(alert|notify|tell|ping|warn|watch|eye)\b/.test(t)) {
    const day = /\b(day|24 ?h)/.test(t)
    return { type: 'CREATE_AGENT', spec: { name: `${a} ±${mv[1]}% ${day ? '24h' : '1h'}`, category: 'sentinel', templateId: 'pct_move', params: { pct: Number(mv[1]), bars: day ? 24 : 4 }, asset: a, product: 'spot', timeframe: day ? '1h' : '15m', mode: 'monitor' } }
  }
  const rsi = t.match(/\brsi\b.*?\b(below|under)\s+(\d{1,2})\b/)
  if (rsi && a && /\b(agent|alert|notify|watch|when|if)\b/.test(t)) {
    const prep = /\b(buy|prepare|propose)\b/.test(t)
    return { type: 'CREATE_AGENT', spec: { name: `${a} RSI < ${rsi[2]}`, category: 'strategy', templateId: 'rsi_threshold', params: { level: Number(rsi[2]), period: 14 }, asset: a, product: 'spot', timeframe: '1h', mode: prep ? 'approval' : 'monitor', ...(prep ? { side: 'BUY' as const, notionalUsd: 50 } : {}) } }
  }
  if (/\b(without|missing|no) (a )?(protective )?stops?\b/.test(t) && /\b(watch|guard|alert|agent|monitor|tell)\b/.test(t)) return { type: 'CREATE_AGENT', spec: { name: 'Missing-stop guardian', category: 'guardian', templateId: 'missing_stop', params: { stopPct: 3 }, asset: null, product: 'perp', timeframe: '5m', mode: 'monitor' } }
  const dd = t.match(/\bdrawdown\b.*?(\d{1,2}(?:\.\d+)?)\s?%/)
  if (dd && /\b(alert|watch|guard|agent|tell)\b/.test(t)) return { type: 'CREATE_AGENT', spec: { name: `Drawdown > ${dd[1]}%`, category: 'guardian', templateId: 'drawdown', params: { pct: Number(dd[1]) }, asset: null, product: 'spot', timeframe: '15m', mode: 'monitor' } }
  if (/\b(price of|how much is|what'?s|what is)\b/.test(t) && a && !/\b(buy|sell)\b/.test(t)) return { type: 'QUERY_PRICE', asset: a }
  if (/\b(risk|exposure|unprotected|liquidation)\b/.test(t) && !/\b(buy|sell|close|stop at)\b/.test(t)) return { type: 'QUERY_RISK' }
  if (/\b(activity|alerts|notifications|what happened)\b/.test(t)) return { type: 'QUERY_ACTIVITY' }
  return null
}

/** Validates model output into an intent; anything invalid becomes UNKNOWN (never a guessed action). */
export function coerceIntent(raw: unknown): HelmIntent {
  let v = raw
  if (typeof v === 'string') { const m = v.match(/\{[\s\S]*\}/); try { v = m ? JSON.parse(m[0]) : null } catch { v = null } }
  const r = IntentSchema.safeParse(v)
  return r.success ? r.data : { type: 'UNKNOWN', reason: 'The model returned an invalid intent' }
}
