import { describe, expect, it } from 'vitest'
import {
  AgentPolicySchema, SeriesCache, TEMPLATES, buildFromTemplate, canTransition, decideTrigger, ema, evaluateAt, explain, findGaps, initialTriggerState, isStale,
  macd, normaliseCandles, requiredBars, rsi, runBacktest, sma, bollinger, atr, pctChange, highestPrev, validatePolicy, StrategySchema, backtestCsv, type Candle, type Strategy, type Node,
} from './index'

const T0 = Date.UTC(2026, 0, 1)
const M = 60_000
const bars = (closes: number[], vol: number[] = [], tf = M): Candle[] => closes.map((c, i) => ({ openTime: T0 + i * tf, closeTime: T0 + (i + 1) * tf - 1, open: i ? closes[i - 1]! : c, high: Math.max(c, i ? closes[i - 1]! : c) + 1, low: Math.min(c, i ? closes[i - 1]! : c) - 1, close: c, volume: vol[i] ?? 10, closed: true }))
const strat = (root: Node, timeframe: Strategy['timeframe'] = '1m'): Strategy => ({ version: 1, timeframe, root })
const policy = (over: Record<string, unknown> = {}) => AgentPolicySchema.parse({ category: 'strategy', objective: 'trading_strategy', accountId: 'acc1', instrument: { asset: 'BTC', product: 'perp' }, strategy: buildFromTemplate('price_breakout', { level: 100, timeframe: '1m' }), mode: 'approval', action: { side: 'BUY', sizing: { type: 'notional', value: '200' }, leverage: 2, stopLossPct: 3 }, ...over })

describe('indicators', () => {
  it('SMA / EMA match hand calculations and respect warm-up', () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4])
    const e = ema([1, 2, 3, 4, 5], 3)
    expect(e[1]).toBeNull(); expect(e[2]).toBe(2); expect(e[3]).toBeCloseTo(3); expect(e[4]).toBeCloseTo(4)
  })
  it("RSI (Wilder) is 100 on a monotonic rise, 0 on a fall, null in warm-up", () => {
    const up = rsi(Array.from({ length: 20 }, (_, i) => 100 + i), 14)
    expect(up[13]).toBeNull(); expect(up[14]).toBe(100)
    const dn = rsi(Array.from({ length: 20 }, (_, i) => 100 - i), 14)
    expect(dn[19]).toBe(0)
  })
  it('RSI matches a reference value (Wilder 14 on a known series)', () => {
    const s = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41, 46.22, 45.64]
    const r = rsi(s, 14)
    expect(r[14]!).toBeCloseTo(70.46, 1)
  })
  it('MACD signal/hist align and warm up', () => {
    const v = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 5) * 10)
    const m = macd(v)
    expect(m.macd[24]).toBeNull(); expect(m.macd[25]).not.toBeNull()
    expect(m.signal[32]).toBeNull(); expect(m.signal[33]).not.toBeNull()
    expect(m.hist[60]!).toBeCloseTo(m.macd[60]! - m.signal[60]!)
  })
  it('Bollinger, ATR, pct change, highest-of-previous', () => {
    const b = bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8, 2)
    expect(b.mid[7]).toBe(5); expect(b.upper[7]).toBe(9); expect(b.lower[7]).toBe(1)
    expect(atr([3, 3, 3, 3], [1, 1, 1, 1], [2, 2, 2, 2], 2)[2]).toBe(2)
    expect(pctChange([100, 110], 1)[1]).toBeCloseTo(10)
    expect(highestPrev([1, 5, 3, 2], 2)).toEqual([null, null, 5, 5])
  })
})

describe('candles', () => {
  it('normalises: dedupes, sorts, drops malformed, marks incomplete', () => {
    const c = bars([1, 2, 3])
    const n = normaliseCandles([c[2]!, c[0]!, c[1]!, c[1]!, { ...c[0]!, openTime: T0 + 99 * M, closeTime: T0 + 100 * M - 1, high: 0, low: 5 }], T0 + 2.5 * M)
    expect(n.map(x => x.close)).toEqual([1, 2, 3])
    expect(n[2]!.closed).toBe(false)
  })
  it('detects gaps and stale data', () => {
    const c = bars([1, 2, 3, 4]); c.splice(1, 2)
    expect(findGaps(c, '1m')).toEqual([[T0 + M, T0 + 2 * M]])
    expect(isStale(bars([1, 2]), '1m', T0 + 2 * M + 10)).toBe(false)
    expect(isStale(bars([1, 2]), '1m', T0 + 10 * M)).toBe(true)
    expect(isStale([], '1m')).toBe(true)
  })
})

describe('evaluation', () => {
  it('distinguishes level (above) from edge (crosses above)', () => {
    const c = new SeriesCache(bars([90, 95, 101, 105]))
    const level = strat({ type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 100 }, multiplier: 1 })
    const edge = strat({ type: 'rule', left: { kind: 'price', field: 'close' }, op: 'crosses_above', right: { kind: 'const', value: 100 }, multiplier: 1 })
    expect(evaluateAt(level.root, c, 2).satisfied).toBe(true)
    expect(evaluateAt(level.root, c, 3).satisfied).toBe(true)
    expect(evaluateAt(edge.root, c, 2).satisfied).toBe(true)
    expect(evaluateAt(edge.root, c, 3).satisfied).toBe(false)
    expect(evaluateAt(edge.root, c, 0).satisfied).toBeNull()
  })
  it('crosses below', () => {
    const c = new SeriesCache(bars([110, 105, 99]))
    expect(evaluateAt({ type: 'rule', left: { kind: 'price', field: 'close' }, op: 'crosses_below', right: { kind: 'const', value: 100 }, multiplier: 1 }, c, 2).satisfied).toBe(true)
  })
  it('nested AND/OR groups with explainable trace', () => {
    const c = new SeriesCache(bars([90, 95, 101], [10, 10, 30]))
    const root: Node = { type: 'group', op: 'and', children: [
      { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 100 }, multiplier: 1 },
      { type: 'group', op: 'or', children: [
        { type: 'rule', left: { kind: 'volume' }, op: 'gt', right: { kind: 'sma', period: 3, source: 'volume' }, multiplier: 1.5 },
        { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'lt', right: { kind: 'const', value: 50 }, multiplier: 1 },
      ] },
    ] }
    const r = evaluateAt(root, c, 2)
    expect(r.satisfied).toBe(true) // 30 > 1.5 × 16.67 = 25
    expect(explain(r)).toHaveLength(3)
    expect(r.rules[1]!.satisfied).toBe(true)
    expect(r.rules[2]!.satisfied).toBe(false)
  })
  it('AND with insufficient data is unknown (null), never true', () => {
    const c = new SeriesCache(bars([101, 102]))
    const r = evaluateAt({ type: 'group', op: 'and', children: [
      { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 100 }, multiplier: 1 },
      { type: 'rule', left: { kind: 'rsi', period: 14 }, op: 'lt', right: { kind: 'const', value: 70 }, multiplier: 1 },
    ] }, c, 1)
    expect(r.satisfied).toBeNull()
    expect(r.rules[1]!.reason).toMatch(/insufficient/)
  })
  it('portfolio / position conditions read scalar inputs; missing → null', () => {
    const c = new SeriesCache([])
    const rule: Node = { type: 'rule', left: { kind: 'portfolio', metric: 'unprotected_positions' }, op: 'gt', right: { kind: 'const', value: 0 }, multiplier: 1 }
    expect(evaluateAt(rule, c, -1, { portfolio: { unprotected_positions: 1 } }).satisfied).toBe(true)
    expect(evaluateAt(rule, c, -1, { portfolio: {} }).satisfied).toBeNull()
    const cross: Node = { type: 'rule', left: { kind: 'funding_rate' }, op: 'crosses_above', right: { kind: 'const', value: 0.05 }, multiplier: 1 }
    const a = evaluateAt(cross, c, -1, { fundingRatePct: 0.02 })
    expect(a.satisfied).toBeNull()
    expect(evaluateAt(cross, c, -1, { fundingRatePct: 0.06 }, Date.now(), a.scalars).satisfied).toBe(true)
  })
  it('time conditions', () => {
    const r = evaluateAt({ type: 'rule', left: { kind: 'time', metric: 'hour_utc' }, op: 'eq', right: { kind: 'const', value: 9 }, multiplier: 1 }, new SeriesCache([]), -1, {}, Date.UTC(2026, 0, 1, 9, 30))
    expect(r.satisfied).toBe(true)
  })
  it('required history covers indicator warm-up', () => {
    expect(requiredBars(buildFromTemplate('macd_crossover'))).toBeGreaterThanOrEqual(105)
    expect(requiredBars(buildFromTemplate('price_breakout', { level: 1 }))).toBe(2)
  })
})

describe('every template builds a valid strategy and evaluates on real-shaped data', () => {
  const series = Array.from({ length: 700 }, (_, i) => 100 + Math.sin(i / 9) * 8 + i * 0.01)
  const c = new SeriesCache(bars(series, series.map((_, i) => 10 + (i % 17))))
  for (const t of TEMPLATES) it(t.id, () => {
    const s = buildFromTemplate(t.id)
    expect(StrategySchema.safeParse(s).success).toBe(true)
    const r = evaluateAt(s.root, c, 699, { fundingRatePct: 0.01, portfolio: { unprotected_positions: 0, max_leverage: 1, max_concentration_pct: 40, drawdown_pct: 0, margin_utilization_pct: 10, stable_pct: 30, equity_usd: 10000 }, position: { pnl_pct: 1, liquidation_distance_pct: 50 } }, Date.UTC(2026, 0, 1, 9))
    expect([true, false, null]).toContain(r.satisfied)
    expect(r.rules.length).toBeGreaterThan(0)
  })
  it('rejects out-of-range template params', () => {
    expect(() => buildFromTemplate('rsi_threshold', { level: 500 })).toThrow()
    expect(() => buildFromTemplate('nope')).toThrow()
  })
})

describe('trigger state machine', () => {
  const m = policy().monitoring
  const res = (s: boolean | null) => ({ satisfied: s, trace: { type: 'rule' as const, op: 'gt', satisfied: s }, rules: [], barTime: 0, price: 0, scalars: {} })
  it('edge: an already-true condition does not fire until it was false', () => {
    let st = initialTriggerState(m)
    let d = decideTrigger(m, st, res(true), 1, 0); expect(d.outcome).toBe('NOT_REARMED'); st = d.next
    d = decideTrigger(m, st, res(false), 2, 0); st = d.next
    d = decideTrigger(m, st, res(true), 3, 10_000_000); expect(d.fire).toBe(true)
  })
  it('duplicate and out-of-order data points never fire twice', () => {
    let st = { ...initialTriggerState(m), armed: true }
    const d1 = decideTrigger(m, st, res(true), 5, 10_000_000); expect(d1.fire).toBe(true); st = d1.next
    expect(decideTrigger(m, st, res(true), 5, 10_000_000).outcome).toBe('DUPLICATE')
    expect(decideTrigger(m, st, res(true), 4, 10_000_000).outcome).toBe('OUT_OF_ORDER')
  })
  it('cooldown suppresses, re-arm required, max triggers stops', () => {
    const mm = { ...m, cooldownSec: 60, maxTriggers: 2 }
    let st = { ...initialTriggerState(mm), armed: true }
    let d = decideTrigger(mm, st, res(true), 1, 1_000_000); expect(d.fire).toBe(true); st = d.next
    d = decideTrigger(mm, st, res(false), 2, 1_010_000); st = d.next
    d = decideTrigger(mm, st, res(true), 3, 1_020_000); expect(d.outcome).toBe('COOLDOWN'); st = d.next
    d = decideTrigger(mm, st, res(false), 4, 1_100_000); st = d.next
    d = decideTrigger(mm, st, res(true), 5, 1_200_000); expect(d.fire).toBe(true); st = d.next
    d = decideTrigger(mm, st, res(false), 6, 1_300_000); st = d.next
    expect(decideTrigger(mm, st, res(true), 7, 9_000_000).outcome).toBe('MAX_TRIGGERS')
  })
  it('debounce requires consecutive confirmations; missing data resets the count', () => {
    const mm = { ...m, consecutive: 2, cooldownSec: 0 }
    let st = { ...initialTriggerState(mm), armed: true }
    let d = decideTrigger(mm, st, res(true), 1); expect(d.outcome).toBe('DEBOUNCING'); st = d.next
    d = decideTrigger(mm, st, res(null), 2); expect(d.outcome).toBe('MISSING_DATA'); st = d.next
    d = decideTrigger(mm, st, res(true), 3); expect(d.outcome).toBe('DEBOUNCING'); st = d.next
    d = decideTrigger(mm, st, res(true), 4); expect(d.fire).toBe(true)
  })
  it('level trigger with rearm fires again only after reset', () => {
    const mm = { ...m, triggerOn: 'level' as const, rearm: true, cooldownSec: 0 }
    let st = initialTriggerState(mm)
    let d = decideTrigger(mm, st, res(true), 1); expect(d.fire).toBe(true); st = d.next
    d = decideTrigger(mm, st, res(true), 2); expect(d.outcome).toBe('NOT_REARMED'); st = d.next
    d = decideTrigger(mm, st, res(false), 3); st = d.next
    expect(decideTrigger(mm, st, res(true), 4).fire).toBe(true)
  })
})

describe('policy validation and lifecycle', () => {
  it('accepts a conservative breakout policy with warnings about stops', () => {
    const v = validatePolicy(policy())
    expect(v.ok).toBe(true)
    expect(v.warnings.join(' ')).toMatch(/does not guarantee/)
  })
  it('rejects leverage above the agent limit, spot leverage, oversize orders, missing action', () => {
    expect(validatePolicy(policy({ action: { side: 'BUY', sizing: { type: 'notional', value: '200' }, leverage: 5 } })).errors.join()).toMatch(/exceeds the agent's maximum/)
    expect(validatePolicy(policy({ instrument: { asset: 'BTC', product: 'spot' }, action: { side: 'BUY', sizing: { type: 'notional', value: '50' }, leverage: 2 } })).errors.join()).toMatch(/Spot orders cannot use leverage/)
    expect(validatePolicy(policy({ action: { side: 'BUY', sizing: { type: 'notional', value: '5000' }, leverage: 1 } })).errors.join()).toMatch(/exceeds the agent's maximum order/)
    expect(validatePolicy(policy({ action: null })).errors.join()).toMatch(/need an action/)
    expect(validatePolicy(policy(), { environment: 'live' }).ok).toBe(false)
  })
  it('rejects excessive depth / rule counts and const-vs-const', () => {
    let deep: Node = { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 1 }, multiplier: 1 }
    for (let i = 0; i < 5; i++) deep = { type: 'group', op: 'and', children: [deep] }
    expect(validatePolicy(policy({ strategy: strat(deep) })).errors.join()).toMatch(/deeper/)
    const cc: Node = { type: 'rule', left: { kind: 'const', value: 1 }, op: 'gt', right: { kind: 'const', value: 0 }, multiplier: 1 }
    expect(validatePolicy(policy({ strategy: strat(cc) })).errors.join()).toMatch(/two fixed numbers/)
    const many = { type: 'group', op: 'and', children: Array.from({ length: 13 }, () => cc) }
    expect(AgentPolicySchema.safeParse({ ...policy(), strategy: strat(many as Node) }).success).toBe(false)
  })
  it('schema refuses executable payloads (strings as operands)', () => {
    expect(StrategySchema.safeParse({ version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'js', code: 'process.exit()' }, op: 'gt', right: { kind: 'const', value: 1 } } }).success).toBe(false)
  })
  it('lifecycle transitions', () => {
    expect(canTransition('DRAFT', 'ACTIVE')).toBe(true)
    expect(canTransition('ACTIVE', 'PAUSED')).toBe(true)
    expect(canTransition('ARCHIVED', 'ACTIVE')).toBe(false)
    expect(canTransition('EXPIRED', 'ACTIVE')).toBe(false)
  })
})

describe('backtesting', () => {
  const up = [...Array.from({ length: 30 }, () => 100), ...Array.from({ length: 30 }, (_, i) => 101 + i)]
  const cfg = { initialCapital: 1000, sizing: { type: 'notional' as const, value: 100 }, direction: 'long' as const, leverage: 1, feeRate: 0.001, slippageBps: 10, stopLossPct: null, takeProfitPct: null, fundingPctPer8h: 0, triggerOn: 'edge' as const }
  const s = buildFromTemplate('price_breakout', { level: 100.5, timeframe: '1m' })
  it('enters at the NEXT bar open (no look-ahead), applies slippage and fees', () => {
    const c = bars(up)
    const r = runBacktest(c, s, cfg)
    expect(r.trades).toHaveLength(1)
    const t = r.trades[0]!
    expect(t.entryTime).toBe(c[31]!.openTime) // signal on bar 30 close → fill at bar 31 open
    expect(t.entryPrice).toBeCloseTo(c[31]!.open * 1.001)
    expect(t.exitReason).toBe('end_of_data')
    expect(t.fees).toBeGreaterThan(0)
    expect(r.metrics.benchmarkReturnPct).not.toBeNull()
  })
  it('future data cannot change past decisions (prefix invariance)', () => {
    const c = bars(up)
    const a = runBacktest(c.slice(0, 40), s, cfg), b = runBacktest(c, s, cfg)
    expect(a.trades[0]!.entryTime).toBe(b.trades[0]!.entryTime)
    expect(a.trades[0]!.entryPrice).toBe(b.trades[0]!.entryPrice)
  })
  it('stop-loss fills at the stop (or worse on a gap) and drawdown is computed', () => {
    const path = [...Array.from({ length: 10 }, () => 100), 101, 102, 95, 90]
    const r = runBacktest(bars(path), buildFromTemplate('price_breakout', { level: 100.5, timeframe: '1m' }), { ...cfg, stopLossPct: 3 })
    const t = r.trades[0]!
    expect(t.exitReason).toBe('stop')
    expect(t.pnl).toBeLessThan(0)
    expect(r.metrics.maxDrawdownPct).toBeGreaterThan(0)
  })
  it('is reproducible and exports CSV', () => {
    const c = bars(up)
    expect(JSON.stringify(runBacktest(c, s, cfg))).toBe(JSON.stringify(runBacktest(c, s, cfg)))
    expect(backtestCsv(runBacktest(c, s, cfg)).split('\n')).toHaveLength(2)
  })
  it('percent sizing uses current equity; refuses account-based strategies; rejects bad sequencing', () => {
    const r = runBacktest(bars(up), s, { ...cfg, sizing: { type: 'percent', value: 50 } })
    expect(r.trades[0]!.quantity * r.trades[0]!.entryPrice).toBeCloseTo(500, 0)
    expect(() => runBacktest(bars(up), buildFromTemplate('missing_stop'), cfg)).toThrow(/market-data/)
    const c = bars(up); const sw = c[3]!; c[3] = c[4]!; c[4] = sw
    expect(() => runBacktest(c, s, cfg)).toThrow(/sequence/)
  })
  it('warm-up: no trades before indicators are valid', () => {
    const r = runBacktest(bars(Array.from({ length: 200 }, (_, i) => 100 + Math.sin(i / 4) * 5)), buildFromTemplate('macd_crossover', { timeframe: '1m' }), cfg)
    for (const t of r.trades) expect(t.entryTime).toBeGreaterThan(T0 + r.warmupBars * M - M)
  })
})

describe('deterministic replay (Try HELM Basic)', () => {
  it('is identical on every run, labelled, and fires a breakout once with edge semantics', async () => {
    const { replayCandles, runReplay, REPLAY_LABEL } = await import('./replay')
    const { buildFromTemplate } = await import('./templates')
    const { AgentPolicySchema } = await import('./schema')
    expect(replayCandles()).toEqual(replayCandles())
    const s = buildFromTemplate('price_breakout', { level: 61000, timeframe: '1m' })
    const mon = (AgentPolicySchema as any).shape?.monitoring?.parse?.({ triggerOn: 'edge', cooldownSec: 0 }) ?? { intervalSec: 60, startAt: null, expiresAt: null, triggerOn: 'edge', rearm: true, cooldownSec: 0, maxTriggers: 10, consecutive: 1 }
    const r = runReplay(s as any, mon, { canPropose: true })
    expect(r.label).toBe(REPLAY_LABEL)
    expect(r.events.filter(e => e.kind === 'TRIGGERED').length).toBeGreaterThanOrEqual(1)
    const first = r.events[0]!
    expect(first.price).toBeGreaterThan(61000)
    expect(r.frames[first.i - 1]!.close).toBeLessThanOrEqual(61000 + 200)
    expect(r.events.some(e => e.kind === 'PROPOSAL')).toBe(true)
  })
})
