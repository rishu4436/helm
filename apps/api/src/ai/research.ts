import { assetIdSchema, marketBriefQuery, marketBriefSchema, marketCardSchema, marketLevelLabels, marketQuerySchema, type MarketBriefQuery, type MarketQuery } from '@helm/shared'
import type { ToolOutcome } from '@helm/ai-engine'
import { z } from 'zod'
import { CoinGecko, ResearchError } from '../engine/coingecko'

const choice = z.object({ id: assetIdSchema, name: z.string().max(120), symbol: z.string().max(32) })
const pendingSchema = z.object({ query: marketQuerySchema, unresolved: z.string().max(120), candidates: z.array(choice).max(6) })
type Pending = z.infer<typeof pendingSchema>
type Prior = { query: MarketQuery; coins: z.infer<typeof choice>[]; pending?: Pending }

const marketInterpretation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('research'), query: marketQuerySchema }).strict(),
  z.object({ kind: z.literal('brief'), query: marketBriefQuery }).strict(),
  z.object({ kind: z.literal('clarify'), question: z.string().trim().min(1).max(160) }).strict(),
  z.object({ kind: z.literal('unrelated') }).strict(),
])
export const marketInterpretationSchema = z.toJSONSchema(marketInterpretation, { target: 'draft-7' })

export function interpretMarketJson(raw: string) {
  try {
    const candidate: unknown = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    const parsed = marketInterpretation.safeParse(candidate)
    return parsed.success ? parsed.data : null
  } catch { return null }
}

export function marketInterpretationPrompt(prior?: Prior) {
  return `Return one JSON object for the user's requested crypto market view. Understand English, Hindi and Hinglish.
Example: "Plot ether since a week ago" => {"kind":"research","query":{"view":"chart","assets":["ethereum"],"days":7}}.
Use view overview for price, chart for a plot or price history, candles for OHLC, analysis for technical analysis, or compare with two assets. Use 1, 7, 30, 90 or 365 days. Default to seven days for a new request with no timeframe. For follow-ups, reuse the previous view and assets unless the user changes them.
For requested support or resistance lines use view "chart" with mark "support", "resistance" or "both". Extract the requested asset name and leave calculation to HELM.
Example: "What's trending?" => {"kind":"brief","query":{"scope":"trending"}}. Other scopes: global, categories, movers, derivatives, liquidity (requires exact network and address).
Missing asset: {"kind":"clarify","question":"Which asset?"}. Account, alerts, trades or other topics: {"kind":"unrelated"}.
Do not answer the request or provide prices. Previous view: ${JSON.stringify(prior && !prior.pending ? prior.query : null)}.`
}

export function priorResearch(history: readonly { role: string; cards: unknown }[]): Prior | undefined {
  for (const row of history) {
    if (row.role !== 'assistant' || !Array.isArray(row.cards)) continue
    for (const item of row.cards) {
      if (item?.kind === 'clarify') {
        const pending = pendingSchema.safeParse(item.data?.market)
        if (pending.success) return { query: pending.data.query, coins: [], pending: pending.data }
      }
      if (item?.kind === 'market') {
        const parsed = marketCardSchema.safeParse(item.data)
        if (!parsed.success) continue
        const { view, days, mark, series } = parsed.data
        const coins = series.map(({ id, name, symbol }) => ({ id, name, symbol }))
        return { query: { view, days, assets: coins.map(c => c.id), ...(mark ? { mark } : {}) }, coins }
      }
    }
  }
}

const duration = /\b(?:(24)[- ]?(?:h(?:ours?)?)|(7|30|90|365)[- ]?(?:d(?:ays?)?)|(seven|thirty|ninety)[- ]days?|(today|(?:a|one|the last)[- ](?:day|week|month|year)|last (?:day|week|month|year))|(?:a|one)[- ]year)\b/i
function readDays(text: string): MarketQuery['days'] | undefined {
  const match = duration.exec(text)
  if (!match) return
  const value = match[0].toLowerCase()
  if (/24|today|\bday$/.test(value) && !match[2] && !match[3]) return 1
  if (/7|seven|week/.test(value) && !/365/.test(value)) return 7
  if (/30|thirty|month/.test(value)) return 30
  if (/90|ninety/.test(value)) return 90
  return 365
}

function marketTimeframeFollowup(input: string, prior?: Prior): MarketQuery | undefined {
  if (!prior || prior.pending) return
  const text = input.trim().replace(/[?.!]+$/, '').trim()
  const days = readDays(text)
  const prefix = text.replace(duration, '').trim()
  if (!days || !/^(?:what about|and|now|show me|switch to|use|for|(?:(?:could|can|would) you )?zoom (?:in|out)(?: to cover)?)(?: (?:for|to|the))*$/i.test(prefix)) return
  return { ...prior.query, view: prior.query.view === 'overview' ? 'chart' : prior.query.view, days }
}

export function resolveMarketTimeframe(input: string, query: MarketQuery, prior?: Prior): MarketQuery {
  const followup = marketTimeframeFollowup(input, prior)
  if (followup) return followup
  const explicit = readDays(input)
  if (explicit) return { ...query, days: explicit }
  const mentionsTime = /\b(?:today|yesterday|hours?|days?|weeks?|months?|years?|din|haft[ae]|mahin[ae]|saal)\b|दिन|हफ्त|हफ़्त|सप्ताह|महीन|साल|घंट/iu.test(input)
  if (mentionsTime) return query
  const sameAssets = prior && query.assets.length === prior.coins.length && query.assets.every((asset, index) => {
    const { id, name, symbol } = prior.coins[index]!
    return [id, name, symbol].some(value => value.toLowerCase() === asset.toLowerCase())
  })
  return { ...query, days: sameAssets ? prior.query.days : 7 }
}

export function marketLevelRequest(input: string, prior?: Prior) {
  const text = input.trim().replace(/[’‘]/g, "'").replace(/[?.!]+$/, '').trim()
  const stripped = text.replace(duration, '').replace(/\s+/g, ' ').trim()
    .replace(/\b(?:over|during|for|in|on)(?: (?:the|past|last|previous|trailing))*$/i, '').trim()
  const match = stripped.match(/^(?:(?:can|could|would) you )?(?:please )?(?:(?:(?:mark|draw|plot|show|highlight|identify)(?: me)?|what is|what's|where is) (?:the )?)?(support|resist[ae]nce)(?: (?:and|&) (support|resist[ae]nce))?(?: (?:lines?|levels?))?(?: (?:for|of|on) (.+))?$/i)
  if (!match) return
  const [, first, second, named] = match
  const mark = second && first!.toLowerCase() !== second.toLowerCase() ? 'both' : /^support$/i.test(first!) ? 'support' : 'resistance'
  const target = named?.replace(/^(?:the )?(?:chart (?:for|of) |token (?=\S)|coin (?=\S))/i, '')
    .replace(/(?:'s)? (?:price )?chart$/i, '').trim()
  const useContext = !target || /^(?:it|this|that|(?:the |this |that )?(?:token|coin|asset|chart))$/i.test(target)
  const inContext = useContext && !prior?.pending && prior?.query.assets.length === 1
  const asset = useContext ? (inContext ? prior.query.assets[0] : undefined) : target
  const days = readDays(text) ?? (inContext ? prior.query.days : 7)
  const query = marketQuerySchema.safeParse({ view: 'chart', assets: [asset], days, mark })
  return { mark, query: query.success ? query.data : undefined }
}

export function deterministicResearch(input: string, prior?: Prior): MarketQuery | undefined {
  const t = input.trim().replace(/[’‘]/g, "'").replace(/[?.!]+$/, '').trim()
  const selected = prior?.pending?.candidates.find(c => c.id === t.toLowerCase() || c.name.toLowerCase() === t.toLowerCase())
  if (selected && prior?.pending) return { ...prior.query, assets: prior.query.assets.map(a => a === prior.pending!.unresolved ? selected.id : a) }
  if (/\b(?:my|our|buy|sell|portfolio|position|liquidation|leverage|balance|agent|monitor|notify|alert|long|short|close|order)\b/i.test(t)) return
  const days = readDays(t)
  const timeframe = marketTimeframeFollowup(t, prior)
  if (timeframe) return timeframe
  const ohlc = /\b(?:candles?|candlesticks?|ohlc)\b/i.test(t)
  const cleaned = t.replace(duration, '').replace(/\b(?:candles?|candlesticks?|ohlc)(?: chart)?\b/gi, 'chart')
    .replace(/\s+/g, ' ').trim().replace(/\b(?:over|during|for|in|on)(?: the)?$/i, '').trim()
  const comp = cleaned.match(/^compare (.+?) (?:with|and|versus|vs\.?|against) (.+)$/i)
  let query: unknown
  if (comp) {
    const lhs = /^(?:it|this|that|them)$/i.test(comp[1]!) ? prior?.query.assets[0] : comp[1]
    if (lhs) query = { view: 'compare', assets: [lhs, comp[2]], days: days ?? prior?.query.days ?? 7 }
  } else {
    const m = cleaned.match(/^(?:(?:show(?: me)?|display|give me) (?:the )?|what(?: is|'s) (?:the )?)?(?:chart (?:for|of)|price of|overview of) (.+)$/i)
    const suffix = cleaned.match(/^(?:show(?: me)?|display|give me) (?:the )?(.+?)(?:'s)?\s+chart$/i)
    const analysis = cleaned.match(/^(?:analy[sz]e|technical analysis (?:of|for)) (.+)$/i)
    const overview = cleaned.match(/^(?:show(?: me)?|display|overview of) ([\p{L}\d][\p{L}\d ._-]{0,38})$/iu)
    const follow = prior && /^(?:(?:show|give) me )?(?:the |its )?(?:technical (?:analysis|indicators)|chart)$/i.test(cleaned)
    const target = (m?.[1] ?? suffix?.[1] ?? analysis?.[1] ?? (follow ? 'it' : overview?.[1]))?.trim().replace(/'s$/i, '')
    const resolved = target && /^(?:it|its|this|that|them)$/i.test(target) ? prior?.query.assets[0] : target
    if (resolved) {
      const view = analysis || (follow && /technical/i.test(cleaned)) ? 'analysis' : ohlc ? 'candles' : suffix || /\bchart\b/i.test(cleaned) || days ? 'chart' : 'overview'
      query = { view, assets: [resolved], days: days ?? prior?.query.days ?? 7 }
    }
  }
  const parsed = marketQuerySchema.safeParse(query)
  return parsed.success ? parsed.data : undefined
}

export function deterministicBrief(text: string): MarketBriefQuery | undefined {
  const liquidity = text.trim().match(/^(?:(?:show me|show) )?(?:onchain |dex )?liquidity (?:for|of) ([a-z0-9][a-z0-9-]{0,40}):([a-z0-9]{20,90})[?.!]?$/i)
  if (liquidity) return { scope: 'liquidity', network: liquidity[1]!.toLowerCase(), address: liquidity[2]! }
  const t = text.trim().toLowerCase().replace(/[?!.,]+$/, '')
  if (/\b(?:my|buy|sell|monitor|alert|notify|trade)\b/.test(t)) return
  if (/\b(?:market overview|global market|crypto market|bitcoin dominance|market cap dominance)\b/.test(t)) return { scope: 'global' }
  if (/\b(?:trending|most searched) (?:assets|coins|tokens|cryptocurrencies)\b/.test(t)) return { scope: 'trending' }
  if (/\b(?:sectors|categories)\b.*\b(?:performing|doing well|strongest|today|performance)\b|^(?:top )?(?:crypto )?(?:sectors|categories)$/.test(t)) return { scope: 'categories' }
  if (/\b(?:top movers|top gainers|biggest gainers|top losers|biggest losers)\b/.test(t)) return { scope: 'movers' }
  if (/^(?:what is happening with|show(?: me)?|what are|compare) (?:the )?(?:funding rates|derivatives|open interest)$/.test(t)) return { scope: 'derivatives' }
}

export async function runBrief(service: CoinGecko, userId: string, input: unknown): Promise<ToolOutcome> {
  const query = marketBriefQuery.safeParse(input)
  if (!query.success) return { result: { error: 'Choose a supported market summary.' } }
  try {
    const brief = await service.brief(query.data, userId)
    return { result: brief, card: { kind: 'market_brief', data: brief } }
  } catch (error) {
    const message = error instanceof ResearchError ? error.message : 'HELM could not display the market summary. Try again shortly.'
    return { result: { error: message }, card: { kind: 'info', data: { title: 'Market summary unavailable', message } } }
  }
}

export async function runResearch(service: CoinGecko, userId: string, input: unknown, prior?: Prior): Promise<ToolOutcome> {
  const parsed = marketQuerySchema.safeParse(input)
  if (!parsed.success) return { result: { error: 'Provide a valid market view, one or two assets, and a supported timeframe.' } }
  const query = parsed.data
  try {
    const outcome = await service.research(query, userId, [...prior?.coins ?? [], ...prior?.pending?.candidates ?? []])
    if ('unresolved' in outcome) {
      const options = outcome.candidates.map(c => ({ id: c.id, alias: `${c.name} (${c.symbol.toUpperCase()}) · ${c.id}` }))
      const question = options.length
        ? `Which asset did you mean by “${outcome.unresolved}”? Choose its CoinGecko ID.`
        : `CoinGecko could not resolve “${outcome.unresolved}”. Try the full asset name or CoinGecko ID.`
      const market = { query, ...outcome }
      return { result: { needsClarification: true, question, options, unresolved: outcome.unresolved }, card: { kind: 'clarify', data: { question, options, market } } }
    }
    const card = outcome.card
    // Keep the full display series out of model context. Only verified, bounded metrics go to the model.
    const series = card.series.map(({ points: _points, candles: _candles, ...metrics }) => metrics)
    return { result: { ...card, series }, card: { kind: 'market', data: card } }
  } catch (error) {
    const message = error instanceof ResearchError ? error.message : 'HELM could not display market data. Try again shortly.'
    return { result: { error: message }, card: { kind: 'info', data: { title: 'Market data unavailable', message } } }
  }
}

export function researchSummary(o: ToolOutcome) {
  const result = o.result as { error?: string; question?: string }
  if (result.error || result.question) return result.error ?? result.question!
  if (o.card?.kind === 'market_brief') {
    const brief = marketBriefSchema.safeParse(o.card.data)
    if (brief.success) return `${brief.data.title} · ${brief.data.source}${brief.data.stale ? ' · cached data' : ''}`
  }
  const parsed = marketCardSchema.safeParse(o.card?.data)
  if (!parsed.success) return 'No verified market data was available.'
  const card = parsed.data
  if (card.levels?.length) {
    const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 6 })
    const levels = card.levels.map(level => `${marketLevelLabels[level.kind]} ${level.price === null ? 'unavailable (insufficient price history)' : `estimate ${format.format(level.price)}`}`)
    return `${card.title} · ${card.days}d\n${levels.join('\n')}\nCoinGecko${card.stale ? ' · cached data' : ''}`
  }
  return card.series.map(s => {
    const price = s.price === null ? 'Price unavailable' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 6 }).format(s.price)
    const change = card.view === 'overview' ? s.change24h : s.returnPct
    return `${s.name}: ${price}${change === null ? '' : `, ${change >= 0 ? '+' : ''}${change.toFixed(2)}% · ${card.view === 'overview' ? '24h' : `${card.days}d`}`}`
  }).join('\n') + (card.stale ? '\nCoinGecko · cached data' : '\nCoinGecko')
}
