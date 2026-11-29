import type { Candle } from './candles'
import { atr, bollinger, ema, highestPrev, lowestPrev, macd, pctChange, rsi, sma, volatility, type Series } from './indicators'
import { LIMITS, type Node, type Operand, type Rule, type Strategy } from './schema'

export interface ScalarInputs {
  fundingRatePct?: number | null
  portfolio?: Partial<Record<string, number | null>>
  position?: Partial<Record<string, number | null>>
}

export interface RuleTrace {
  id: string; label: string; op: Rule['op']
  left: number | null; right: number | null
  prevLeft: number | null; prevRight: number | null
  /** true / false, or null when data is insufficient (warm-up, missing account data). */
  satisfied: boolean | null
  reason: string
}
export interface NodeTrace { type: 'group' | 'rule'; op: string; label?: string; satisfied: boolean | null; children?: NodeTrace[]; rule?: RuleTrace }
export interface EvalResult {
  satisfied: boolean | null
  trace: NodeTrace
  rules: RuleTrace[]
  barTime: number | null
  price: number | null
  /** Scalar operand values for this evaluation, persisted so the next evaluation can detect crosses on them. */
  scalars: Record<string, number>
}

const SERIES_KINDS = new Set(['const', 'price', 'volume', 'sma', 'ema', 'rsi', 'macd', 'bollinger', 'atr', 'highest', 'lowest', 'pct_change', 'volatility'])
export const isSeriesOperand = (o: Operand) => SERIES_KINDS.has(o.kind)
export const operandKey = (o: Operand) => JSON.stringify(o)

/** Bars needed before every indicator in the strategy is out of its warm-up window (with a 3× margin for EMA-type smoothing). */
export function requiredBars(s: Strategy): number {
  let need = 2
  const visit = (o: Operand) => {
    switch (o.kind) {
      case 'sma': case 'highest': case 'lowest': case 'pct_change': case 'volatility': need = Math.max(need, o.period + 2); break
      case 'bollinger': need = Math.max(need, o.period + 2); break
      case 'ema': case 'rsi': case 'atr': need = Math.max(need, o.period * 3 + 2); break
      case 'macd': need = Math.max(need, (o.slow + o.signal) * 3); break
    }
  }
  const walk = (n: Node) => { if (n.type === 'rule') { visit(n.left); visit(n.right) } else n.children.forEach(walk) }
  walk(s.root); if (s.exit) walk(s.exit)
  return Math.min(need, LIMITS.maxHistoryBars)
}

/** Lazily computes and caches indicator series for one candle array. Values at index i use only bars ≤ i. */
export class SeriesCache {
  private m = new Map<string, Series>()
  readonly close: number[]; readonly vol: number[]
  constructor(readonly candles: Candle[]) { this.close = candles.map(c => c.close); this.vol = candles.map(c => c.volume) }
  series(o: Operand): Series {
    const k = operandKey(o)
    const hit = this.m.get(k); if (hit) return hit
    const c = this.candles, n = c.length
    let s: Series
    switch (o.kind) {
      case 'const': s = new Array(n).fill(o.value); break
      case 'price': s = c.map(x => x[o.field ?? 'close']); break
      case 'volume': s = [...this.vol]; break
      case 'sma': s = sma(o.source === 'volume' ? this.vol : this.close, o.period); break
      case 'ema': s = ema(this.close, o.period); break
      case 'rsi': s = rsi(this.close, o.period); break
      case 'macd': { const r = macd(this.close, o.fast, o.slow, o.signal); s = o.line === 'signal' ? r.signal : o.line === 'hist' ? r.hist : r.macd; break }
      case 'bollinger': { const r = bollinger(this.close, o.period, o.k); s = r[o.band]; break }
      case 'atr': s = atr(c.map(x => x.high), c.map(x => x.low), this.close, o.period); break
      case 'highest': s = highestPrev(c.map(x => x.high), o.period); break
      case 'lowest': s = lowestPrev(c.map(x => x.low), o.period); break
      case 'pct_change': s = pctChange(this.close, o.period); break
      case 'volatility': s = volatility(this.close, o.period); break
      default: s = new Array(n).fill(null)
    }
    this.m.set(k, s)
    return s
  }
}

function scalarValue(o: Operand, inp: ScalarInputs, now: number): number | null {
  switch (o.kind) {
    case 'funding_rate': return inp.fundingRatePct ?? null
    case 'portfolio': return inp.portfolio?.[o.metric] ?? null
    case 'position': return inp.position?.[o.metric] ?? null
    case 'time': { const d = new Date(now); return o.metric === 'hour_utc' ? d.getUTCHours() : o.metric === 'weekday_utc' ? d.getUTCDay() : d.getUTCMinutes() }
    default: return null
  }
}

const fmt = (x: number | null) => (x === null ? 'n/a' : Math.abs(x) >= 1000 ? x.toFixed(2) : Math.abs(x) >= 1 ? x.toFixed(4) : x.toPrecision(4))
export function describeOperand(o: Operand): string {
  switch (o.kind) {
    case 'const': return fmt(o.value)
    case 'price': return o.field === 'close' || !o.field ? 'price' : `${o.field} price`
    case 'volume': return 'volume'
    case 'sma': return `SMA${o.period}${o.source === 'volume' ? '(volume)' : ''}`
    case 'ema': return `EMA${o.period}`
    case 'rsi': return `RSI${o.period}`
    case 'macd': return o.line === 'macd' ? 'MACD' : `MACD ${o.line}`
    case 'bollinger': return `Bollinger ${o.band}(${o.period},${o.k})`
    case 'atr': return `ATR${o.period}`
    case 'highest': return `${o.period}-bar high`
    case 'lowest': return `${o.period}-bar low`
    case 'pct_change': return `${o.period}-bar % change`
    case 'volatility': return `${o.period}-bar volatility %`
    case 'funding_rate': return 'funding rate %'
    case 'portfolio': return o.metric.replace(/_/g, ' ')
    case 'position': return `position ${o.metric.replace(/_/g, ' ')}`
    case 'time': return o.metric.replace(/_/g, ' ')
  }
}
const OP_TEXT: Record<Rule['op'], string> = { gt: '>', gte: '≥', lt: '<', lte: '≤', eq: '=', crosses_above: 'crosses above', crosses_below: 'crosses below' }
export const describeRule = (r: Rule) => r.label ?? `${describeOperand(r.left)} ${OP_TEXT[r.op]} ${r.multiplier !== 1 ? `${r.multiplier}× ` : ''}${describeOperand(r.right)}`

/**
 * Evaluate a strategy tree at bar index `i` of `cache.candles` (completed candles only).
 * Crosses on series operands compare bar i with bar i−1. Crosses on scalar operands (funding, account metrics)
 * compare against `prevScalars` persisted from the previous evaluation; with no previous value they are null (not satisfied).
 */
export function evaluateAt(root: Node, cache: SeriesCache, i: number, inp: ScalarInputs = {}, now = Date.now(), prevScalars: Record<string, number> = {}): EvalResult {
  const rules: RuleTrace[] = []
  const scalars: Record<string, number> = {}
  const val = (o: Operand, idx: number): number | null => {
    if (o.kind === 'const') return o.value
    if (isSeriesOperand(o)) { if (idx < 0) return null; return cache.series(o)[idx] ?? null }
    const v = scalarValue(o, inp, now)
    if (v !== null) scalars[operandKey(o)] = v
    return v
  }
  const prev = (o: Operand): number | null => (o.kind === 'const' ? o.value : isSeriesOperand(o) ? (i - 1 >= 0 ? cache.series(o)[i - 1] ?? null : null) : prevScalars[operandKey(o)] ?? null)
  let n = 0
  const walk = (node: Node): NodeTrace => {
    if (node.type === 'group') {
      const children = node.children.map(walk)
      const vals = children.map(c => c.satisfied)
      let satisfied: boolean | null
      if (node.op === 'and') satisfied = vals.includes(false) ? false : vals.includes(null) ? null : true
      else satisfied = vals.includes(true) ? true : vals.includes(null) ? null : false
      return { type: 'group', op: node.op, label: node.label, satisfied, children }
    }
    n++
    const m = node.multiplier ?? 1
    const L = val(node.left, i), R0 = val(node.right, i)
    const R = R0 === null ? null : R0 * m
    const pL = node.op.startsWith('crosses') ? prev(node.left) : null
    const pR0 = node.op.startsWith('crosses') ? prev(node.right) : null
    const pR = pR0 === null ? null : pR0 * m
    let satisfied: boolean | null = null
    let reason: string
    if (L === null || R === null) reason = 'insufficient data (indicator warm-up or account data unavailable)'
    else {
      switch (node.op) {
        case 'gt': satisfied = L > R; break
        case 'gte': satisfied = L >= R; break
        case 'lt': satisfied = L < R; break
        case 'lte': satisfied = L <= R; break
        case 'eq': satisfied = Math.abs(L - R) <= Math.max(1e-9, Math.abs(R) * 1e-6); break
        case 'crosses_above': satisfied = pL === null || pR === null ? null : pL <= pR && L > R; break
        case 'crosses_below': satisfied = pL === null || pR === null ? null : pL >= pR && L < R; break
      }
      reason = satisfied === null ? 'no previous value to detect a cross' : `${describeOperand(node.left)} ${fmt(L)} vs ${m !== 1 ? `${m}× ` : ''}${describeOperand(node.right)} ${fmt(R)}${node.op.startsWith('crosses') ? ` (previous ${fmt(pL)} vs ${fmt(pR)})` : ''}`
    }
    const rt: RuleTrace = { id: node.id ?? `r${n}`, label: describeRule(node), op: node.op, left: L, right: R, prevLeft: pL, prevRight: pR, satisfied, reason }
    rules.push(rt)
    return { type: 'rule', op: node.op, satisfied, rule: rt }
  }
  const trace = walk(root)
  const bar = cache.candles[i]
  return { satisfied: trace.satisfied, trace, rules, barTime: bar?.openTime ?? null, price: bar?.close ?? null, scalars }
}

/** Human explanation built strictly from the evaluation trace (never invented). */
export function explain(r: EvalResult): string[] {
  return r.rules.map(x => `${x.label}: ${x.satisfied === true ? 'satisfied' : x.satisfied === false ? 'not satisfied' : 'unknown'} — ${x.reason}`)
}

export function countRules(n: Node): number { return n.type === 'rule' ? 1 : n.children.reduce((a, c) => a + countRules(c), 0) }
export function depth(n: Node): number { return n.type === 'rule' ? 1 : 1 + Math.max(...n.children.map(depth)) }
export function usesKinds(n: Node, kinds: string[]): boolean {
  if (n.type === 'rule') return kinds.includes(n.left.kind) || kinds.includes(n.right.kind)
  return n.children.some(c => usesKinds(c, kinds))
}
