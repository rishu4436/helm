/** One OHLCV bar. Times are epoch ms. `closed` = the venue's close time has passed (completed candle). */
export interface Candle { openTime: number; closeTime: number; open: number; high: number; low: number; close: number; volume: number; closed: boolean }

export const TIMEFRAMES = ['1m', '5m', '15m', '1h', '4h', '1d'] as const
export type Timeframe = (typeof TIMEFRAMES)[number]
export const TF_MS: Record<Timeframe, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 }

/**
 * Normalise a candle series: sort by openTime, drop duplicates (last write wins), drop malformed bars,
 * and mark bars whose closeTime is in the future as incomplete. Strategy evaluation only ever uses completed bars.
 */
export function normaliseCandles(input: Candle[], now = Date.now()): Candle[] {
  const m = new Map<number, Candle>()
  for (const c of input) {
    if (![c.openTime, c.closeTime, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite)) continue
    if (c.high < c.low || c.close <= 0 || c.closeTime <= c.openTime) continue
    m.set(c.openTime, { ...c, closed: c.closeTime < now })
  }
  return [...m.values()].sort((a, b) => a.openTime - b.openTime)
}

export const completed = (cs: Candle[]) => cs.filter(c => c.closed)

/** Gaps in a completed series (missing bars), as [fromOpenTime, toOpenTime] pairs. */
export function findGaps(cs: Candle[], tf: Timeframe): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (let i = 1; i < cs.length; i++) if (cs[i]!.openTime - cs[i - 1]!.openTime > TF_MS[tf]) out.push([cs[i - 1]!.openTime + TF_MS[tf], cs[i]!.openTime - TF_MS[tf]])
  return out
}

/** Data is stale when the newest completed bar closed more than 2 intervals (+ grace) ago. */
export function isStale(cs: Candle[], tf: Timeframe, now = Date.now(), graceMs = 30_000): boolean {
  const last = [...cs].reverse().find(c => c.closed)
  if (!last) return true
  return now - last.closeTime > 2 * TF_MS[tf] + graceMs
}
