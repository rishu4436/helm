import { z } from 'zod'
import { atr, bollinger, ema, macd, rsi, sma, volatility } from '@helm/agent-engine'
import { assetIdSchema, marketBriefSchema, marketCardSchema, marketLevelLabels, type MarketBrief, type MarketBriefQuery, type MarketCard, type MarketQuery } from '@helm/shared'

const BASE = 'https://pro-api.coingecko.com/api/v3'
const number = z.number().finite()
const time = z.number().int().positive().max(8.64e15)
const observation = z.tuple([time, number.nonnegative()])
const asset = z.object({ id: assetIdSchema, name: z.string().max(120), symbol: z.string().max(32) })
const search = z.object({ coins: z.array(asset).max(500) })
const market = z.array(asset.extend({
  current_price: number.nonnegative().nullable(),
  price_change_percentage_24h: number.nullable(),
  market_cap: number.nonnegative().nullable(),
  fully_diluted_valuation: number.nonnegative().nullish(),
  total_volume: number.nonnegative().nullable(),
  circulating_supply: number.nonnegative().nullish(),
  total_supply: number.nonnegative().nullish(),
  max_supply: number.nonnegative().nullish(),
  ath: number.nonnegative().nullish(),
  atl: number.nonnegative().nullish(),
  last_updated: z.string().datetime({ offset: true }).nullish(),
})).max(20)
const chart = z.object({ prices: z.array(observation).max(10_000), total_volumes: z.array(observation).max(10_000) })
const candle = z.tuple([time, number.positive(), number.positive(), number.positive(), number.positive()])
  .refine(([, o, h, l, c]) => l <= Math.min(o, c) && h >= Math.max(o, c))
const ohlc = z.array(candle).max(10_000)
type Candle = z.infer<typeof candle>
const usage = z.object({
  plan: z.string().max(80), rate_limit_request_per_minute: number.nonnegative(),
  monthly_call_credit: number.nonnegative(), current_total_monthly_calls: number.nonnegative(),
  current_remaining_monthly_calls: number.nonnegative(),
  api_key_rate_limit_request_per_minute: number.nonnegative().nullish(),
  api_key_monthly_call_credit: number.nonnegative().nullish(),
  api_key_current_total_monthly_calls: number.nonnegative().nullish(),
})
const globalMarket = z.object({ data: z.object({
  total_market_cap: z.object({ usd: number }), total_volume: z.object({ usd: number }),
  market_cap_percentage: z.object({ btc: number.nullish(), eth: number.nullish() }),
  market_cap_change_percentage_24h_usd: number.nullish(), updated_at: z.number().int().positive().max(8.64e12).nullish(),
}) })
const trending = z.object({ coins: z.array(z.object({ item: asset.extend({
  market_cap_rank: number.nullish(), data: z.object({ price: number.nullish(), price_change_percentage_24h: z.object({ usd: number.nullish() }).nullish() }).nullish(),
}) })).max(100) })
const categories = z.array(z.object({
  name: z.string().max(120), market_cap: number.nullish(), market_cap_change_24h: number.nullish(), volume_24h: number.nullish(),
  updated_at: z.string().datetime({ offset: true }).nullish(),
})).max(2000)
const mover = asset.extend({ usd: number.nullish(), usd_24h_change: number.nullish() })
const movers = z.object({ top_gainers: z.array(mover).max(100), top_losers: z.array(mover).max(100) })
const derivatives = z.array(asset.extend({ open_interest: number.nullish(), funding_rate: number.nullish(),
  open_interest_change_percentage_24h: number.nullish(),
})).max(2000)
const decimal = z.string().regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/).max(160).transform(Number).pipe(number.nonnegative()).nullish()
const token = z.object({ data: z.object({ attributes: z.object({ name: z.string().max(120), symbol: z.string().max(32),
  price_usd: decimal, total_reserve_in_usd: decimal, fdv_usd: decimal, volume_usd: z.object({ h24: decimal }).nullish(),
}) }) })
type Asset = z.infer<typeof asset>
type Point = z.infer<typeof observation>

type ErrorCode = 'UNCONFIGURED' | 'BUDGET' | 'RATE_LIMIT' | 'AUTH' | 'UNAVAILABLE' | 'INVALID_DATA' | 'NOT_FOUND'
export class ResearchError extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message) }
}

interface Cached { value: unknown; freshUntil: number; staleUntil: number }
export interface ResearchQuota {
  reserve(userId: string, feature: string, at: Date, limits: { monthly: number; minute: number }): Promise<void>
}
export class CoinGecko {
  private readonly cache = new Map<string, Cached>()
  private readonly inflight = new Map<string, Promise<unknown>>()
  private blockedUntil = 0
  private failures = 0
  private verified: { limits: z.infer<typeof usage>; asOf: string; requestsAtCheck: number } | null = null
  private readonly counters = { cacheHits: 0, coalesced: 0, staleServed: 0, requests: 0, failures: 0, throttled: 0 }

  constructor(private readonly options: {
    key?: string; monthly: number; minute: number; quota: ResearchQuota; disabled?: boolean;
    fetch?: typeof fetch; now?: () => number;
  }) {}

  get enabled() { return !!this.options.key && !this.options.disabled }
  status() {
    return { enabled: this.enabled, counters: { ...this.counters }, circuitOpen: this.blockedUntil > this.now(),
      configuredBudget: this.options.monthly, configuredRateLimit: this.options.minute, upstream: this.verified }
  }

  async verifyUsage(userId: string) {
    const { value, stale } = await this.request('key', {}, usage, 300_000, userId)
    if (!stale && this.verified?.limits !== value) this.verified = { limits: value, asOf: new Date(this.now()).toISOString(), requestsAtCheck: this.counters.requests }
    return this.verified
  }

  async brief(query: MarketBriefQuery, userId: string): Promise<MarketBrief> {
    const { scope } = query
    const result = (title: string, rows: MarketBrief['rows'], stale: boolean, updatedAt: string | null = null) => {
      if (!rows.length) throw new ResearchError('NOT_FOUND', 'CoinGecko returned no entries for that market view.')
      return marketBriefSchema.parse({ title, source: scope === 'liquidity' ? 'GeckoTerminal' : 'CoinGecko', updatedAt, rows, stale })
    }
    if (scope === 'liquidity') {
      const { value: { data: { attributes: a } }, stale } = await this.request(`onchain/networks/${query.network}/tokens/${query.address}`, {}, token, 120_000, userId)
      return result('Onchain token liquidity', [{ label: `${a.symbol.toUpperCase()} · ${query.network}`, metrics: [
        dollars('Indexed DEX reserves', a.total_reserve_in_usd), dollars('24h DEX volume', a.volume_usd?.h24), dollars('USD price', a.price_usd), dollars('Fully diluted valuation', a.fdv_usd),
      ] }], stale)
    }
    if (scope === 'global') {
      const { value: { data }, stale } = await this.request('global', {}, globalMarket, 120_000, userId)
      return result('Crypto market', [
        { label: 'Market value', metrics: [dollars('Market cap', data.total_market_cap.usd), percentage('24h market cap change', data.market_cap_change_percentage_24h_usd), dollars('24h volume', data.total_volume.usd)] },
        { label: 'Market cap dominance', metrics: [percentage('Bitcoin', data.market_cap_percentage.btc), percentage('Ethereum', data.market_cap_percentage.eth)] },
      ], stale, data.updated_at ? new Date(data.updated_at * 1000).toISOString() : null)
    }
    if (scope === 'trending') {
      const { value, stale } = await this.request('search/trending', {}, trending, 300_000, userId)
      return result('Trending searches', value.coins.slice(0, 8).map(({ item }) => ({
        label: item.name, metrics: [dollars('USD price', item.data?.price), percentage('24h change', item.data?.price_change_percentage_24h?.usd)],
      })), stale)
    }
    if (scope === 'categories') {
      const { value, stale } = await this.request('coins/categories', {}, categories, 300_000, userId)
      const top = value.filter(c => c.market_cap_change_24h != null && (c.market_cap ?? 0) > 0)
        .sort((a, b) => b.market_cap_change_24h! - a.market_cap_change_24h!).slice(0, 8)
      const updated = top.flatMap(c => c.updated_at ? [Date.parse(c.updated_at)] : [])
      return result('Categories by 24h market cap change', top.map(c => ({
        label: c.name, metrics: [percentage('24h change', c.market_cap_change_24h), dollars('Market cap', c.market_cap), dollars('24h volume', c.volume_24h)],
      })), stale, updated.length ? new Date(Math.min(...updated)).toISOString() : null)
    }
    if (scope === 'movers') {
      const { value, stale } = await this.request('coins/top_gainers_losers', { vs_currency: 'usd', duration: '24h' }, movers, 300_000, userId)
      return result('Top movers over 24h', [...value.top_gainers.slice(0, 4), ...value.top_losers.slice(0, 4)].map(c => ({
        label: c.name, metrics: [percentage('24h change', c.usd_24h_change), dollars('USD price', c.usd)],
      })), stale)
    }
    const { value, stale } = await this.request('derivatives/underlyings', {}, derivatives, 120_000, userId)
    const top = value.filter(c => (c.open_interest ?? 0) > 0).sort((a, b) => b.open_interest! - a.open_interest!).slice(0, 8)
    return result('Derivatives by open interest', top.map(c => ({
      label: c.name, metrics: [dollars('Open interest', c.open_interest), percentage('24h open interest change', c.open_interest_change_percentage_24h),
        { label: 'Funding rate (source units)', value: c.funding_rate ?? null, unit: 'index' }],
    })), stale)
  }

  private now() { return this.options.now?.() ?? Date.now() }

  async currentPrices(ids: string[], userId: string) {
    const coins = z.array(assetIdSchema).min(1).max(20).parse([...new Set(ids)].sort())
    const result = await this.request('coins/markets', { vs_currency: 'usd', ids: coins.join(',') }, market, 60_000, userId)
    return result.stale ? [] : result.value
  }

  private async request<T>(path: string, params: Record<string, string>, schema: z.ZodType<T>, ttl: number, userId: string) {
    if (!this.enabled) throw new ResearchError('UNCONFIGURED', 'CoinGecko market research is currently unavailable.')
    const query = new URLSearchParams(params)
    const url = `${BASE}/${path}?${query}`
    const cached = this.cache.get(url)
    const now = this.now()
    if (cached && cached.freshUntil > now) { this.counters.cacheHits++; return { value: cached.value as T, stale: false } }
    let pending = this.inflight.get(url)
    if (!pending) {
      if (this.inflight.size >= 32) throw new ResearchError('RATE_LIMIT', 'Too many market lookups are in progress. Try again shortly.')
      const feature = path.includes('/contract/') ? 'contract_lookup' : path.startsWith('onchain/') ? 'onchain_token' : path.split('/').at(-1)!
      pending = this.load(url, feature, schema, ttl, userId)
      this.inflight.set(url, pending)
      void pending.finally(() => this.inflight.delete(url)).catch(() => undefined)
    } else this.counters.coalesced++
    try { return { value: await pending as T, stale: false } }
    catch (error) {
      if (cached && cached.staleUntil > this.now() && error instanceof ResearchError && ['RATE_LIMIT', 'BUDGET', 'UNAVAILABLE'].includes(error.code)) {
        this.counters.staleServed++
        return { value: cached.value as T, stale: true }
      }
      throw error
    }
  }

  private async load<T>(url: string, feature: string, schema: z.ZodType<T>, ttl: number, userId: string) {
    if (this.blockedUntil > this.now()) throw new ResearchError('RATE_LIMIT', 'CoinGecko is temporarily unavailable. Try again shortly.')
    const config = this.options
    const upstream = this.verified?.limits
    const limits = { monthly: Math.min(config.monthly, upstream?.api_key_monthly_call_credit ?? upstream?.monthly_call_credit ?? config.monthly),
      minute: Math.min(config.minute, upstream?.api_key_rate_limit_request_per_minute ?? upstream?.rate_limit_request_per_minute ?? config.minute) }
    if (feature !== 'key' && this.verified && Date.parse(this.verified.asOf) + 600_000 > this.now()) {
      const usedAfterCheck = this.counters.requests - this.verified.requestsAtCheck
      if (this.verified.limits.current_remaining_monthly_calls <= usedAfterCheck) {
        throw new ResearchError('BUDGET', 'CoinGecko reported no remaining credits for this request.')
      }
    }
    if (limits.monthly <= 0) throw new ResearchError('BUDGET', 'The CoinGecko plan has no available monthly allowance.')
    if (limits.minute <= 0) throw new ResearchError('RATE_LIMIT', 'The CoinGecko key has no available request rate.')
    await this.options.quota.reserve(userId, feature, new Date(this.now()), limits)
    this.counters.requests++
    let response: Response
    try {
      response = await (this.options.fetch ?? fetch)(url, {
        headers: { 'x-cg-pro-api-key': this.options.key! },
        redirect: 'error',
        signal: AbortSignal.timeout(6500),
      })
    } catch {
      this.counters.failures++
      this.backoff()
      throw new ResearchError('UNAVAILABLE', 'CoinGecko did not respond. Try again shortly.')
    }
    if (response.status === 429) {
      this.counters.throttled++
      const retry = response.headers.get('retry-after')
      const delay = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - this.now() : 60_000
      this.blockedUntil = this.now() + Math.max(1000, Math.min(Number.isFinite(delay) ? delay : 60_000, 300_000))
      throw new ResearchError('RATE_LIMIT', 'CoinGecko is rate-limited. Try again shortly.')
    }
    if (!response.ok) {
      this.counters.failures++
      if ([401, 403].includes(response.status)) throw new ResearchError('AUTH', 'CoinGecko access is unavailable. Contact the HELM operator.')
      if (response.status === 404) throw new ResearchError('NOT_FOUND', 'CoinGecko did not find that record.')
      this.backoff()
      throw new ResearchError('UNAVAILABLE', 'CoinGecko market data is temporarily unavailable.')
    }
    const decoded = schema.safeParse(await readJson(response).catch(() => null))
    if (!decoded.success) {
      this.counters.failures++
      throw new ResearchError('INVALID_DATA', 'CoinGecko returned an unreadable market response.')
    }
    this.failures = 0
    const now = this.now()
    this.cache.delete(url)
    this.cache.set(url, { value: decoded.data, freshUntil: now + ttl, staleUntil: now + 4 * ttl })
    if (this.cache.size > 512) this.cache.delete(this.cache.keys().next().value!)
    return decoded.data
  }

  private backoff() {
    this.failures++
    if (this.failures >= 3) this.blockedUntil = this.now() + Math.min(120_000, 5000 * 2 ** (this.failures - 3))
  }

  private async resolve(queryInput: string, userId: string, known: readonly Asset[]) {
    const input = queryInput.trim().toLowerCase()
    const exact = input.startsWith('id:')
    const q = exact ? input.slice(3) : input
    if (exact && !assetIdSchema.safeParse(q).success) return { coin: null, candidates: [] as Asset[], stale: false }
    const reference = queryInput.trim().match(/^([a-z0-9][a-z0-9-]{0,40}):([A-Za-z0-9]{20,90})$/i)
    if (reference) {
      const [, platform, address] = reference
      try {
        const contract = await this.request(`coins/${platform!.toLowerCase()}/contract/${encodeURIComponent(address!)}`, {}, asset, 15 * 60_000, userId)
        return { coin: contract.value, candidates: [] as Asset[], stale: contract.stale }
      } catch (error) {
        if (!(error instanceof ResearchError) || error.code !== 'NOT_FOUND') throw error
        return { coin: null, candidates: [] as Asset[], stale: false }
      }
    }
    const prior = known.find(c => c.id === q)
    if (prior) return { coin: prior, candidates: [] as Asset[], stale: false }
    const { value, stale } = await this.request('search', { query: q }, search, 15 * 60_000, userId)
    const id = value.coins.find(c => c.id === q)
    if (exact) return { coin: id ?? null, candidates: [], stale }
    // Agreement between the provider ID and full asset name takes precedence
    // for research. A query that is also the asset's ticker stays ambiguous.
    if (id && id.name.toLowerCase() === q && id.symbol.toLowerCase() !== q) return { coin: id, candidates: [], stale }
    const names = value.coins.filter(c => c.name.toLowerCase() === q)
    const symbols = value.coins.filter(c => c.symbol.toLowerCase() === q)
    const candidates = [...new Map([...names, ...symbols].map(c => [c.id, c])).values()]
    // A ticker can also be a CoinGecko ID. Preserve ambiguity for ticker-shaped input.
    if (candidates.length > 1) return { coin: null, candidates: candidates.slice(0, 6), stale }
    if (id || candidates[0]) return { coin: id ?? candidates[0]!, candidates: [], stale }
    return { coin: null, candidates: value.coins.slice(0, 6), stale }
  }

  async research(query: MarketQuery, userId: string, known: readonly Asset[] = []): Promise<
    { card: MarketCard } | { unresolved: string; candidates: Asset[] }
  > {
    const resolved = await Promise.all(query.assets.map(q => this.resolve(q, userId, known)))
    for (const [i, result] of resolved.entries()) {
      if (!result.coin) return { unresolved: query.assets[i]!, candidates: result.candidates }
    }
    const coins = resolved.map(r => r.coin!)
    if (new Set(coins.map(c => c.id)).size !== coins.length) return { unresolved: 'a second, distinct asset', candidates: [] }
    const [latest, history, candleHistory] = await Promise.all([
      this.request('coins/markets', { vs_currency: 'usd', ids: coins.map(c => c.id).sort().join(',') }, market, 60_000, userId),
      query.view === 'overview' || query.view === 'candles' ? [] : Promise.all(coins.map(c => this.request(`coins/${encodeURIComponent(c.id)}/market_chart`, { vs_currency: 'usd', days: String(query.days) }, chart, query.days === 1 ? 90_000 : 5 * 60_000, userId))),
      query.view === 'candles' || query.view === 'analysis' ? this.request(`coins/${encodeURIComponent(coins[0]!.id)}/ohlc`, { vs_currency: 'usd', days: String(query.days) }, ohlc, query.days === 1 ? 90_000 : 300_000, userId)
        .catch((error: unknown) => { if (query.view === 'candles') throw error; return null }) : null,
    ])
    const candles = [...new Map((candleHistory?.value ?? []).filter(([t]) => t <= this.now()).map(c => [c[0], c])).values()].sort(([a], [b]) => a - b)
    const closePoints = candles.map(([t, , , , close]): Point => [t, close])
    const prices = query.view === 'candles' ? [closePoints] : history.map(r => orderedPoints(r.value.prices, true))
    if (query.view === 'compare' && prices.every(points => points.length > 0)) {
      const start = Math.max(...prices.map(p => p[0]![0]))
      const end = Math.min(...prices.map(p => p.at(-1)![0]))
      for (const [i, p] of prices.entries()) prices[i] = p.filter(([at]) => at >= start && at <= end)
    }
    const series = coins.map((coin, i) => {
      const row = latest.value.find(c => c.id === coin.id)
      const points = prices[i] ?? []
      const last = points.at(-1)
      const intervalMinutes = samplingMinutes(points)
      const returnPct = points.length >= 2 ? percent(points[0]![1], last![1]) : null
      const metrics: MarketCard['series'][number]['metrics'] = query.view === 'analysis'
        ? analyze(points, orderedPoints(history[i]?.value.total_volumes ?? [], false), intervalMinutes, candles)
        : query.view === 'overview' ? [
          { label: 'Market cap', value: row?.market_cap ?? null, unit: 'USD' },
          { label: 'Fully diluted valuation', value: row?.fully_diluted_valuation ?? null, unit: 'USD' },
          { label: '24h volume', value: row?.total_volume ?? null, unit: 'USD' },
          { label: 'Circulating supply', value: row?.circulating_supply ?? null, unit: 'index' },
          { label: 'Total supply', value: row?.total_supply ?? null, unit: 'index' },
          { label: 'Maximum supply', value: row?.max_supply ?? null, unit: 'index' },
          { label: 'All-time high', value: row?.ath ?? null, unit: 'USD' },
          { label: 'All-time low', value: row?.atl ?? null, unit: 'USD' },
        ] : []
      return { ...coin, price: row?.current_price ?? null, change24h: row?.price_change_percentage_24h ?? null, returnPct, observations: points.length, intervalMinutes, points: downsample(points), metrics,
        ...(query.view === 'candles' ? { candles: downsample(candles) } : {}) }
    })
    const latestDates = latest.value.flatMap(c => c.last_updated ? [Date.parse(c.last_updated)] : []).filter(Number.isFinite)
    const chartDates = prices.flatMap(p => p.length ? [p.at(-1)![0]] : [])
    const dates = query.view === 'overview' ? latestDates : chartDates
    const limitations = query.view === 'overview' ? [] : ['Periods use observed prices. No missing samples are filled.']
    const marked = query.mark ? recentLevels(prices[0] ?? [], series[0]!.intervalMinutes)
      .filter(level => query.mark === 'both' || query.mark === level.kind) : undefined
    if (marked) limitations.push(marked.some(level => level.price === null)
      ? 'Level estimates require 20 prior regularly spaced price samples.'
      : 'Levels estimate the low and high of 20 prior price samples.')
    if (query.view !== 'overview' && series.some(s => s.observations < 2)) limitations.push('Insufficient history to plot or calculate period returns.')
    if (query.view === 'analysis' && series.some(s => s.intervalMinutes === null)) limitations.push('Sampling is irregular or insufficient for rolling indicators.')
    if (query.view === 'analysis' && !candles.length) limitations.push('CoinGecko candles are unavailable for ATR.')
    if (query.view === 'candles') limitations.push('OHLC candles use CoinGecko’s reported interval. Candle volume is unavailable in this view.')
    return { card: marketCardSchema.parse({
      view: query.view, title: coins.map(c => c.name).join(' vs ').slice(0, 200), days: query.days, source: 'CoinGecko',
      updatedAt: dates.length ? new Date(Math.min(...dates)).toISOString() : null,
      stale: latest.stale || history.some(h => h.stale) || resolved.some(r => r.stale) || candleHistory?.stale === true,
      series, limitations, ...(marked ? { mark: query.mark, levels: marked } : {}),
    }) }
  }
}

const dollars = (label: string, value: number | null | undefined) => ({ label, value: value ?? null, unit: 'USD' as const })
const percentage = (label: string, value: number | null | undefined) => ({ label, value: value ?? null, unit: '%' as const })

async function readJson(response: Response) {
  const limit = 2_000_000
  const reader = response.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let length = 0
  let text = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode()) as unknown
      length += value.length
      if (length > limit) throw new Error('Response limit exceeded')
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function orderedPoints(points: Point[], positive: boolean): Point[] {
  return [...new Map(points.filter(([, n]) => !positive || n > 0)).entries()].sort(([a], [b]) => a - b)
}

function downsample<T>(points: T[]) {
  if (points.length <= 96) return points
  return Array.from({ length: 96 }, (_, i) => points[Math.round(i * (points.length - 1) / 95)]!)
}

function samplingMinutes(points: Point[]) {
  // CoinGecko can append a current observation to hourly or daily history.
  // The main interval is inferred from completed gaps, with tolerance for source timestamps.
  if (points.length < 4) return null
  const gaps = points.slice(1, -1).map(([t], i) => (t - points[i]![0]) / 60_000).sort((a, b) => a - b)
  const minutes = Math.round(gaps[Math.floor(gaps.length / 2)]!)
  return minutes > 0 && gaps.every(gap => Math.abs(gap - minutes) <= Math.max(1, minutes * .1)) ? minutes : null
}

const percent = (first: number, last: number) => first > 0 ? (last / first - 1) * 100 : null

function recentLevels(points: Point[], interval: number | null) {
  // Match the technical analysis lookback and keep the latest two observations out of the estimate.
  const previous = interval === null ? [] : points.slice(-22, -2).map(([, price]) => price)
  return [
    { kind: 'support', price: previous.length === 20 ? Math.min(...previous) : null },
    { kind: 'resistance', price: previous.length === 20 ? Math.max(...previous) : null },
  ] as const
}

function analyze(points: Point[], volumes: Point[], interval: number | null, candles: Candle[]): MarketCard['series'][number]['metrics'] {
  const values = points.map(([, p]) => p)
  const observations = interval ? values.slice(0, -1) : []
  const last = (v: Array<number | null>) => v.at(-1) ?? null
  let peak = 0
  let drawdown = 0
  for (const p of values) { peak = Math.max(peak, p); drawdown = Math.min(drawdown, percent(peak, p) ?? 0) }
  const band = bollinger(observations, 20)
  const convergence = macd(observations)
  const candleInterval = samplingMinutes(candles.map(([t, , , , close]) => [t, close]))
  const atrValue = candleInterval === null ? null : last(atr(candles.map(c => c[2]), candles.map(c => c[3]), candles.map(c => c[4])))
  return [
    { label: 'SMA 20', value: last(sma(observations, 20)), unit: 'USD' },
    { label: 'EMA 20', value: last(ema(observations, 20)), unit: 'USD' },
    { label: 'RSI 14', value: last(rsi(observations)), unit: 'index' },
    { label: 'MACD', value: last(convergence.macd), unit: 'USD' },
    { label: 'MACD signal', value: last(convergence.signal), unit: 'USD' },
    { label: 'Bollinger upper 20', value: last(band.upper), unit: 'USD' },
    { label: 'Bollinger lower 20', value: last(band.lower), unit: 'USD' },
    { label: candleInterval ? `ATR 14 (${candleInterval}m candles)` : 'ATR 14', value: atrValue, unit: 'USD' },
    { label: 'Volatility per sample (20)', value: last(volatility(observations, 20)), unit: '%' },
    { label: 'Maximum drawdown', value: values.length >= 2 ? drawdown : null, unit: '%' },
    { label: 'Reported volume change', value: volumes.length >= 2 ? percent(volumes[0]![1], volumes.at(-1)![1]) : null, unit: '%' },
    ...recentLevels(points, interval).map(level => dollars(`${marketLevelLabels[level.kind]} estimate`, level.price)),
  ]
}
