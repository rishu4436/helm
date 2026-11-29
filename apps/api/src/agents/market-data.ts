import type { PrismaClient } from '@prisma/client'
import { GuardedHttp, type FetchLike } from '@helm/connectors'
import { TF_MS, isStale, normaliseCandles, type Candle, type Timeframe } from '@helm/agent-engine'

/**
 * Shared public market-data engine for agents.
 * - One cache entry per provider|product|symbol|timeframe, shared by every user's agents (100 users watching
 *   BTCUSDT on Binance cause one fetch per new candle, not 100).
 * - Concurrent requests for the same key share one in-flight request (dedup).
 * - REST polling of documented public kline endpoints (demo hosts where they exist), through GuardedHttp,
 *   so the HELM environment guard still applies. A WebSocket feed is NOT used in this version.
 * - Per-provider request budget (token bucket) and exponential backoff after errors.
 * - Completed vs incomplete candles are marked; strategies only use completed ones (no look-ahead).
 */
export type MdProvider = 'binance' | 'bybit' | 'okx'
export interface MarketRef { provider: MdProvider; product: 'spot' | 'perp'; asset: string }
export interface CandleSet { key: string; source: string; candles: Candle[]; fetchedAt: number; stale: boolean; error: string | null }

const SOURCES: Record<string, string> = {
  'binance|spot': 'Binance Demo spot klines (demo-api.binance.com)',
  'binance|perp': 'Binance Demo USDⓈ-M klines (demo-fapi.binance.com)',
  'bybit|spot': 'Bybit Demo public spot klines (api-demo.bybit.com)',
  'bybit|perp': 'Bybit Demo public linear klines (api-demo.bybit.com)',
  'okx|spot': 'OKX public candles (production market data, read-only)',
  'okx|perp': 'OKX public swap candles (production market data, read-only)',
}
const OKX_BAR: Record<Timeframe, string> = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1D' }
const BYBIT_TF: Record<Timeframe, string> = { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '4h': '240', '1d': 'D' }

export const marketKey = (r: MarketRef) => `${r.provider}|${r.product}|${r.asset}`
export const isMdProvider = (p: string): p is MdProvider => p === 'binance' || p === 'bybit' || p === 'okx'

class Bucket {
  private tokens: number; private at = Date.now()
  constructor(private readonly perSec: number, private readonly burst: number) { this.tokens = burst }
  take(): boolean { const now = Date.now(); this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSec); this.at = now; if (this.tokens < 1) return false; this.tokens -= 1; return true }
}

export interface MdStats { fetches: number; cacheHits: number; dedupedWaits: number; errors: number; budgetDenied: number; keys: number }

export class MarketDataService {
  private cache = new Map<string, CandleSet>()
  private inflight = new Map<string, Promise<CandleSet>>()
  private funding = new Map<string, { at: number; v: number | null }>()
  private backoff = new Map<string, { until: number; n: number }>()
  private buckets: Record<MdProvider, Bucket> = { binance: new Bucket(8, 20), bybit: new Bucket(5, 10), okx: new Bucket(5, 10) }
  readonly stats: MdStats = { fetches: 0, cacheHits: 0, dedupedWaits: 0, errors: 0, budgetDenied: 0, keys: 0 }
  constructor(private readonly fetchImpl?: FetchLike, private readonly prisma?: PrismaClient, private readonly now: () => number = Date.now) {}

  private http(p: MdProvider) { return new GuardedHttp(p, this.fetchImpl ?? (globalThis.fetch as unknown as FetchLike), 8000) }

  private async get(p: MdProvider, url: string): Promise<unknown> {
    const r = await this.http(p).request({ method: 'GET', url, authenticated: false })
    if (r.status === 429 || r.status === 418) throw Object.assign(new Error('rate limited by venue'), { code: 'RATE_LIMITED' })
    if (r.status >= 400) throw Object.assign(new Error(`HTTP ${r.status}`), { code: 'UNAVAILABLE' })
    return r.body
  }

  private async fetchCandles(r: MarketRef, tf: Timeframe, limit: number): Promise<Candle[]> {
    const sym = `${r.asset}USDT`
    const lim = Math.max(2, Math.min(limit, 1000))
    const ms = TF_MS[tf]
    if (r.provider === 'binance') {
      const base = r.product === 'perp' ? 'https://demo-fapi.binance.com/fapi/v1/klines' : 'https://demo-api.binance.com/api/v3/klines'
      const rows = (await this.get('binance', `${base}?symbol=${sym}&interval=${tf}&limit=${lim}`)) as Array<[number, string, string, string, string, string, number]>
      if (!Array.isArray(rows)) throw Object.assign(new Error('bad kline payload'), { code: 'BAD_PAYLOAD' })
      return rows.map(k => ({ openTime: k[0], closeTime: k[6], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], closed: false }))
    }
    if (r.provider === 'bybit') {
      const b = (await this.get('bybit', `https://api-demo.bybit.com/v5/market/kline?category=${r.product === 'perp' ? 'linear' : 'spot'}&symbol=${sym}&interval=${BYBIT_TF[tf]}&limit=${Math.min(lim, 1000)}`)) as { retCode?: number; result?: { list?: string[][] } }
      if (b.retCode !== 0 || !Array.isArray(b.result?.list)) throw Object.assign(new Error('bad kline payload'), { code: 'BAD_PAYLOAD' })
      return b.result!.list!.map(k => ({ openTime: +k[0]!, closeTime: +k[0]! + ms - 1, open: +k[1]!, high: +k[2]!, low: +k[3]!, close: +k[4]!, volume: +k[5]!, closed: false }))
    }
    const inst = r.product === 'perp' ? `${r.asset}-USDT-SWAP` : `${r.asset}-USDT`
    const b = (await this.get('okx', `https://www.okx.com/api/v5/market/candles?instId=${inst}&bar=${OKX_BAR[tf]}&limit=${Math.min(lim, 300)}`)) as { code?: string; data?: string[][] }
    if (b.code !== '0' || !Array.isArray(b.data)) throw Object.assign(new Error('bad candle payload'), { code: 'BAD_PAYLOAD' })
    return b.data.map(k => ({ openTime: +k[0]!, closeTime: +k[0]! + ms - 1, open: +k[1]!, high: +k[2]!, low: +k[3]!, close: +k[4]!, volume: +k[5]!, closed: false }))
  }

  /**
   * Candles for (market, timeframe) with at least `bars` completed bars when the venue has them.
   * Re-fetches only when a new candle should have completed since the last fetch (or the cache is too short).
   */
  async candles(r: MarketRef, tf: Timeframe, bars: number): Promise<CandleSet> {
    const key = `${marketKey(r)}|${tf}`
    const now = this.now()
    const c = this.cache.get(key)
    const lastClosed = c ? [...c.candles].reverse().find(x => x.closed) : undefined
    const fresh = c && !c.error && c.candles.filter(x => x.closed).length >= Math.min(bars, 990) && lastClosed && now < lastClosed.closeTime + TF_MS[tf] + 1500 && now - c.fetchedAt < TF_MS[tf]
    if (fresh) { this.stats.cacheHits++; return { ...c!, candles: normaliseCandles(c!.candles, now), stale: isStale(c!.candles, tf, now) } }
    const inflight = this.inflight.get(key)
    if (inflight) { this.stats.dedupedWaits++; return inflight }
    const bo = this.backoff.get(key)
    if (bo && now < bo.until && c) return { ...c, stale: isStale(c.candles, tf, now), error: c.error ?? 'backing off after errors' }
    if (!this.buckets[r.provider].take()) {
      this.stats.budgetDenied++
      if (c) return { ...c, stale: isStale(c.candles, tf, now) }
      return { key, source: SOURCES[`${r.provider}|${r.product}`]!, candles: [], fetchedAt: now, stale: true, error: 'provider request budget exhausted; retry next cycle' }
    }
    const p = (async (): Promise<CandleSet> => {
      try {
        this.stats.fetches++
        const raw = await this.fetchCandles(r, tf, bars + 2)
        const candles = normaliseCandles(raw, this.now())
        const set: CandleSet = { key, source: SOURCES[`${r.provider}|${r.product}`]!, candles, fetchedAt: this.now(), stale: isStale(candles, tf, this.now()), error: null }
        if (!candles.length) set.error = 'venue returned no candles'
        this.cache.set(key, set); this.backoff.delete(key)
        this.stats.keys = this.cache.size
        const last = [...candles].reverse().find(x => x.closed)
        await this.prisma?.marketDataCheckpoint.upsert({ where: { key }, create: { key, lastBarTime: last ? new Date(last.openTime) : null, lastFetchAt: new Date(), consecutiveErrors: 0 }, update: { lastBarTime: last ? new Date(last.openTime) : undefined, lastFetchAt: new Date(), lastError: null, consecutiveErrors: 0 } }).catch(() => null)
        return set
      } catch (e) {
        this.stats.errors++
        const n = (this.backoff.get(key)?.n ?? 0) + 1
        this.backoff.set(key, { until: this.now() + Math.min(300_000, 2000 * 2 ** n), n })
        const msg = (e as { code?: string; message?: string }).code ?? (e as Error).message ?? 'error'
        await this.prisma?.marketDataCheckpoint.upsert({ where: { key }, create: { key, lastError: msg, consecutiveErrors: 1 }, update: { lastError: msg, consecutiveErrors: { increment: 1 } } }).catch(() => null)
        if (c) return { ...c, stale: isStale(c.candles, tf, this.now()), error: msg }
        return { key, source: SOURCES[`${r.provider}|${r.product}`]!, candles: [], fetchedAt: this.now(), stale: true, error: msg }
      } finally { this.inflight.delete(key) }
    })()
    this.inflight.set(key, p)
    return p
  }

  /** Venue-reported last funding rate in percent (perpetuals). Cached 60 s. null when unavailable — never guessed. */
  async fundingRatePct(r: MarketRef): Promise<number | null> {
    if (r.product !== 'perp') return null
    const key = marketKey(r)
    const c = this.funding.get(key)
    if (c && this.now() - c.at < 60_000) return c.v
    let v: number | null = null
    try {
      if (r.provider === 'binance') { const b = (await this.get('binance', `https://demo-fapi.binance.com/fapi/v1/premiumIndex?symbol=${r.asset}USDT`)) as { lastFundingRate?: string }; v = b.lastFundingRate ? Number(b.lastFundingRate) * 100 : null }
      else if (r.provider === 'bybit') { const b = (await this.get('bybit', `https://api-demo.bybit.com/v5/market/tickers?category=linear&symbol=${r.asset}USDT`)) as { result?: { list?: Array<{ fundingRate?: string }> } }; const f = b.result?.list?.[0]?.fundingRate; v = f ? Number(f) * 100 : null }
      else { const b = (await this.get('okx', `https://www.okx.com/api/v5/public/funding-rate?instId=${r.asset}-USDT-SWAP`)) as { data?: Array<{ fundingRate?: string }> }; const f = b.data?.[0]?.fundingRate; v = f ? Number(f) * 100 : null }
      if (v !== null && !Number.isFinite(v)) v = null
    } catch { v = null }
    this.funding.set(key, { at: this.now(), v })
    return v
  }

  /** Paginated historical candles for backtests (Binance Demo / Bybit Demo; bounded to `maxBars`). */
  async history(r: MarketRef, tf: Timeframe, from: number, to: number, maxBars = 5000): Promise<{ candles: Candle[]; source: string }> {
    const out: Candle[] = []
    const ms = TF_MS[tf]
    const want = Math.min(maxBars, Math.ceil((to - from) / ms))
    if (want <= 0) return { candles: [], source: SOURCES[`${r.provider}|${r.product}`]! }
    let start = from
    for (let page = 0; page < 10 && out.length < want && start < to; page++) {
      const lim = Math.min(1000, want - out.length)
      let rows: Candle[] = []
      if (r.provider === 'binance') {
        const base = r.product === 'perp' ? 'https://demo-fapi.binance.com/fapi/v1/klines' : 'https://demo-api.binance.com/api/v3/klines'
        const k = (await this.get('binance', `${base}?symbol=${r.asset}USDT&interval=${tf}&startTime=${start}&endTime=${to}&limit=${lim}`)) as Array<[number, string, string, string, string, string, number]>
        rows = k.map(x => ({ openTime: x[0], closeTime: x[6], open: +x[1], high: +x[2], low: +x[3], close: +x[4], volume: +x[5], closed: false }))
      } else if (r.provider === 'bybit') {
        const b = (await this.get('bybit', `https://api-demo.bybit.com/v5/market/kline?category=${r.product === 'perp' ? 'linear' : 'spot'}&symbol=${r.asset}USDT&interval=${BYBIT_TF[tf]}&start=${start}&end=${to}&limit=${lim}`)) as { result?: { list?: string[][] } }
        rows = (b.result?.list ?? []).map(k => ({ openTime: +k[0]!, closeTime: +k[0]! + ms - 1, open: +k[1]!, high: +k[2]!, low: +k[3]!, close: +k[4]!, volume: +k[5]!, closed: false }))
      } else throw Object.assign(new Error('Backtest history is available from Binance Demo and Bybit Demo data'), { code: 'UNSUPPORTED' })
      if (!rows.length) break
      out.push(...rows)
      start = Math.max(...rows.map(x => x.openTime)) + ms
    }
    return { candles: normaliseCandles(out, this.now()).filter(c => c.openTime >= from && c.closeTime <= to), source: SOURCES[`${r.provider}|${r.product}`]! }
  }
}
