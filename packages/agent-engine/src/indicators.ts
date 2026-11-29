/**
 * Technical indicators over completed-candle series. Each function returns an array aligned with the input
 * (same length); positions inside the warm-up window are `null`, never a guessed value.
 * Formulas: SMA (arithmetic mean), EMA (α = 2/(n+1), seeded with the SMA of the first n values),
 * RSI (Wilder's smoothing, period n), MACD (EMA12−EMA26, signal = EMA9 of MACD), Bollinger (SMA ± k·σ, population σ),
 * ATR (Wilder), rolling highest/lowest, percentage change over n bars.
 */
export type Series = Array<number | null>

export function sma(v: number[], n: number): Series {
  const out: Series = new Array(v.length).fill(null)
  let s = 0
  for (let i = 0; i < v.length; i++) { s += v[i]!; if (i >= n) s -= v[i - n]!; if (i >= n - 1) out[i] = s / n }
  return out
}

export function ema(v: number[], n: number): Series {
  const out: Series = new Array(v.length).fill(null)
  if (v.length < n) return out
  const a = 2 / (n + 1)
  let e = v.slice(0, n).reduce((x, y) => x + y, 0) / n
  out[n - 1] = e
  for (let i = n; i < v.length; i++) { e = v[i]! * a + e * (1 - a); out[i] = e }
  return out
}

function emaOfSeries(s: Series, n: number): Series {
  const start = s.findIndex(x => x !== null)
  const out: Series = new Array(s.length).fill(null)
  if (start < 0) return out
  const vals = s.slice(start) as number[]
  const e = ema(vals, n)
  for (let i = 0; i < e.length; i++) out[start + i] = e[i]!
  return out
}

export function rsi(v: number[], n = 14): Series {
  const out: Series = new Array(v.length).fill(null)
  if (v.length <= n) return out
  let g = 0, l = 0
  for (let i = 1; i <= n; i++) { const d = v[i]! - v[i - 1]!; if (d >= 0) g += d; else l -= d }
  g /= n; l /= n
  out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l)
  for (let i = n + 1; i < v.length; i++) {
    const d = v[i]! - v[i - 1]!
    g = (g * (n - 1) + Math.max(d, 0)) / n
    l = (l * (n - 1) + Math.max(-d, 0)) / n
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l)
  }
  return out
}

export function macd(v: number[], fast = 12, slow = 26, signal = 9): { macd: Series; signal: Series; hist: Series } {
  const f = ema(v, fast), s = ema(v, slow)
  const m: Series = v.map((_, i) => (f[i] !== null && s[i] !== null ? f[i]! - s[i]! : null))
  const sig = emaOfSeries(m, signal)
  return { macd: m, signal: sig, hist: m.map((x, i) => (x !== null && sig[i] !== null ? x - sig[i]! : null)) }
}

export function bollinger(v: number[], n = 20, k = 2): { mid: Series; upper: Series; lower: Series } {
  const mid = sma(v, n)
  const upper: Series = new Array(v.length).fill(null), lower: Series = new Array(v.length).fill(null)
  for (let i = n - 1; i < v.length; i++) {
    const m = mid[i]!
    let s = 0
    for (let j = i - n + 1; j <= i; j++) s += (v[j]! - m) ** 2
    const sd = Math.sqrt(s / n)
    upper[i] = m + k * sd; lower[i] = m - k * sd
  }
  return { mid, upper, lower }
}

export function atr(h: number[], l: number[], c: number[], n = 14): Series {
  const out: Series = new Array(c.length).fill(null)
  if (c.length <= n) return out
  const tr = c.map((_, i) => (i === 0 ? h[0]! - l[0]! : Math.max(h[i]! - l[i]!, Math.abs(h[i]! - c[i - 1]!), Math.abs(l[i]! - c[i - 1]!))))
  let a = tr.slice(1, n + 1).reduce((x, y) => x + y, 0) / n
  out[n] = a
  for (let i = n + 1; i < c.length; i++) { a = (a * (n - 1) + tr[i]!) / n; out[i] = a }
  return out
}

/** Highest value of the PREVIOUS n bars (excludes the current bar, so a breakout above it is meaningful). */
export function highestPrev(v: number[], n: number): Series {
  return v.map((_, i) => (i < n ? null : Math.max(...v.slice(i - n, i))))
}
export function lowestPrev(v: number[], n: number): Series {
  return v.map((_, i) => (i < n ? null : Math.min(...v.slice(i - n, i))))
}
export function pctChange(v: number[], n: number): Series {
  return v.map((x, i) => (i < n || v[i - n] === 0 ? null : ((x - v[i - n]!) / v[i - n]!) * 100))
}
/** Population standard deviation of simple returns over n bars, in percent (volatility proxy). */
export function volatility(v: number[], n: number): Series {
  const r = v.map((x, i) => (i === 0 ? 0 : (x - v[i - 1]!) / v[i - 1]!))
  return v.map((_, i) => {
    if (i < n) return null
    const w = r.slice(i - n + 1, i + 1)
    const m = w.reduce((a, b) => a + b, 0) / n
    return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / n) * 100
  })
}
