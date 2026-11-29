/**
 * Deterministic market REPLAY for the public "Try HELM Basic" demo.
 * The price path is SYNTHETIC (seeded PRNG + a scripted dip / breakout), identical on every run, and always labelled as
 * a replay. It never pretends to be live market data. The real agent evaluator and trigger state machine run on it.
 */
import type { Candle } from './candles'
import { SeriesCache, evaluateAt, requiredBars, explain } from './evaluate'
import { decideTrigger, initialTriggerState, type TriggerOutcome } from './trigger'
import type { Strategy, AgentPolicy } from './schema'

export const REPLAY_LABEL = 'REPLAY · deterministic synthetic BTC/USDT 1m prices (not live market data)'

function mulberry32(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

/** 480 one-minute candles: drift, a 4 % dip (RSI oversold), recovery, consolidation under 61 000, then a breakout to ~63 000. */
export function replayCandles(start = Date.UTC(2026, 0, 5, 9, 0, 0), n = 480): Candle[] {
  const rnd = mulberry32(20261129)
  const out: Candle[] = []
  let px = 60_000
  for (let i = 0; i < n; i++) {
    const phase = i < 120 ? 0.2 : i < 170 ? -9 : i < 240 ? 6 : i < 360 ? 0.3 * Math.sin(i / 9) : i < 420 ? 6.5 : -1
    const target = i >= 300 && i < 360 ? Math.min(px, 60_850) : px
    const o = px
    const c = Math.max(1000, target + phase * 6 + (rnd() - 0.5) * 40)
    const h = Math.max(o, c) + rnd() * 18, l = Math.min(o, c) - rnd() * 18
    const vol = 4 + rnd() * 6 + (i >= 360 && i < 420 ? 12 : 0) + (i >= 120 && i < 170 ? 8 : 0)
    out.push({ openTime: start + i * 60_000, closeTime: start + (i + 1) * 60_000 - 1, open: round(o), high: round(h), low: round(l), close: round(c), volume: round(vol), closed: true })
    px = c
  }
  return out
}
const round = (x: number) => Math.round(x * 100) / 100

export interface ReplayFrame { i: number; t: number; close: number; satisfied: boolean | null; outcome: TriggerOutcome | 'WARMUP' }
export interface ReplayEvent { i: number; t: number; kind: 'TRIGGERED' | 'PROPOSAL'; price: number; reason: string; explanation: string[] }
export interface ReplayResult { label: string; symbol: string; timeframe: '1m'; warmupBars: number; frames: ReplayFrame[]; events: ReplayEvent[]; triggers: number }

export function runReplay(strategy: Strategy, monitoring: AgentPolicy['monitoring'], opts: { canPropose: boolean }): ReplayResult {
  const candles = replayCandles()
  const cache = new SeriesCache(candles)
  const warm = Math.min(candles.length - 1, Math.max(1, requiredBars(strategy)))
  let st = initialTriggerState(monitoring)
  const frames: ReplayFrame[] = [], events: ReplayEvent[] = []
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!
    if (i < warm) { frames.push({ i, t: c.openTime, close: c.close, satisfied: null, outcome: 'WARMUP' }); continue }
    // Replay clock: each bar is evaluated right after it closes (no look-ahead).
    const now = c.closeTime + 1
    const r = evaluateAt(strategy.root, cache, i, {}, now, st.prevScalars)
    const d = decideTrigger(monitoring, st, r, c.openTime, now)
    st = d.next
    frames.push({ i, t: c.openTime, close: c.close, satisfied: r.satisfied, outcome: d.outcome })
    if (d.fire) {
      events.push({ i, t: c.openTime, kind: 'TRIGGERED', price: c.close, reason: d.reason, explanation: explain(r).slice(0, 6) })
      if (opts.canPropose) events.push({ i, t: c.openTime, kind: 'PROPOSAL', price: c.close, reason: 'Opportunity prepared for review (replay). Nothing executes without your confirmation.', explanation: [] })
    }
  }
  return { label: REPLAY_LABEL, symbol: 'BTC/USDT', timeframe: '1m', warmupBars: warm, frames, events, triggers: st.triggerCount }
}
