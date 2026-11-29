import type { Candle } from './candles'
import { TF_MS } from './candles'
import { SeriesCache, evaluateAt, requiredBars, usesKinds } from './evaluate'
import type { Strategy } from './schema'

export interface BacktestConfig {
  initialCapital: number
  /** Fixed USD notional per trade, or percent of current equity. */
  sizing: { type: 'notional'; value: number } | { type: 'percent'; value: number }
  direction: 'long' | 'short'
  leverage: number
  /** Taker fee rate per side, e.g. 0.001 = 0.10 %. */
  feeRate: number
  /** Adverse slippage applied to every fill, in basis points. */
  slippageBps: number
  stopLossPct: number | null
  takeProfitPct: number | null
  /** Perpetual funding assumption in % per 8 h (positive = longs pay). 0 for spot. */
  fundingPctPer8h: number
  triggerOn: 'edge' | 'level'
}
export interface BacktestTrade { entryTime: number; entryPrice: number; exitTime: number; exitPrice: number; quantity: number; side: 'long' | 'short'; pnl: number; pnlPct: number; fees: number; funding: number; exitReason: 'stop' | 'take_profit' | 'exit_rule' | 'end_of_data' }
export interface BacktestResult {
  kind: 'HISTORICAL_BACKTEST'
  bars: number; warmupBars: number; from: number | null; to: number | null
  trades: BacktestTrade[]
  equity: Array<[number, number]>
  metrics: { totalReturnPct: number; maxDrawdownPct: number; trades: number; winRatePct: number | null; avgWin: number | null; avgLoss: number | null; profitFactor: number | null; exposurePct: number; benchmarkReturnPct: number | null; feesTotal: number; fundingTotal: number; finalEquity: number }
  assumptions: string[]
}

export const BACKTEST_UNSUPPORTED_KINDS = ['portfolio', 'position', 'funding_rate']

/**
 * Bar-by-bar historical simulation without look-ahead:
 *  - signals are evaluated on the CLOSE of completed bar i using only bars ≤ i;
 *  - entries/exits from signals fill at the OPEN of bar i+1 with adverse slippage;
 *  - stop / take-profit are checked against bar high/low from the entry bar onward; if both are touched in one bar,
 *    the stop is assumed first (conservative); gaps through a stop fill at the bar open (worse), never at the stop.
 */
export function runBacktest(candlesIn: Candle[], s: Strategy, cfg: BacktestConfig): BacktestResult {
  if ([s.root, ...(s.exit ? [s.exit] : [])].some(r => usesKinds(r, BACKTEST_UNSUPPORTED_KINDS))) throw new Error('Backtests support market-data conditions only (no account, position or live funding conditions)')
  const candles = candlesIn.filter(c => c.closed)
  for (let i = 1; i < candles.length; i++) if (candles[i]!.openTime <= candles[i - 1]!.openTime) throw new Error('Candles out of sequence')
  const cache = new SeriesCache(candles)
  const warm = Math.min(requiredBars(s), candles.length)
  const slip = cfg.slippageBps / 10_000
  const long = cfg.direction === 'long'
  let cash = cfg.initialCapital
  let pos: { qty: number; entry: number; entryTime: number; fees: number; funding: number; margin: number } | null = null
  let pendingEntry = false, pendingExit = false
  let prevSat: boolean | null = null
  const trades: BacktestTrade[] = []
  const equity: Array<[number, number]> = []
  let barsIn = 0, feesTotal = 0, fundingTotal = 0
  const barHours = TF_MS[s.timeframe] / 3_600_000
  const mtm = (px: number) => (pos ? cash + pos.margin + (long ? 1 : -1) * pos.qty * (px - pos.entry) : cash)
  const close = (time: number, rawPx: number, reason: BacktestTrade['exitReason']) => {
    if (!pos) return
    const px = long ? rawPx * (1 - slip) : rawPx * (1 + slip)
    const fee = pos.qty * px * cfg.feeRate
    const gross = (long ? 1 : -1) * pos.qty * (px - pos.entry)
    const pnl = gross - fee - pos.fees - pos.funding
    cash += pos.margin + gross - fee - pos.funding
    feesTotal += fee
    trades.push({ entryTime: pos.entryTime, entryPrice: pos.entry, exitTime: time, exitPrice: px, quantity: pos.qty, side: cfg.direction, pnl, pnlPct: (pnl / (pos.qty * pos.entry)) * 100, fees: fee + pos.fees, funding: pos.funding, exitReason: reason })
    pos = null
  }
  for (let i = 0; i < candles.length; i++) {
    const b = candles[i]!
    // 1) fills scheduled from the previous bar's close happen at this bar's open
    if (pendingExit && pos) { close(b.openTime, b.open, 'exit_rule'); pendingExit = false }
    if (pendingEntry && !pos) {
      const px = long ? b.open * (1 + slip) : b.open * (1 - slip)
      const notional = cfg.sizing.type === 'notional' ? cfg.sizing.value : (mtm(b.open) * cfg.sizing.value) / 100
      const margin = notional / cfg.leverage
      const fee = notional * cfg.feeRate
      if (margin + fee <= cash && notional > 0) {
        pos = { qty: notional / px, entry: px, entryTime: b.openTime, fees: fee, funding: 0, margin }
        cash -= margin + fee; feesTotal += fee
      }
      pendingEntry = false
    }
    // 2) protective exits inside this bar
    if (pos) {
      const stop = cfg.stopLossPct ? pos.entry * (long ? 1 - cfg.stopLossPct / 100 : 1 + cfg.stopLossPct / 100) : null
      const tp = cfg.takeProfitPct ? pos.entry * (long ? 1 + cfg.takeProfitPct / 100 : 1 - cfg.takeProfitPct / 100) : null
      const hitStop = stop !== null && (long ? b.low <= stop : b.high >= stop)
      const hitTp = tp !== null && (long ? b.high >= tp : b.low <= tp)
      if (hitStop) close(b.openTime, long ? Math.min(b.open, stop!) : Math.max(b.open, stop!), 'stop')
      else if (hitTp) close(b.openTime, long ? Math.max(b.open, tp!) : Math.min(b.open, tp!), 'take_profit')
    }
    if (pos) {
      barsIn++
      const f = pos.qty * b.close * (cfg.fundingPctPer8h / 100) * (barHours / 8) * (long ? 1 : -1)
      pos.funding += f; fundingTotal += f
    }
    // 3) signals on this bar's close (only once warm)
    if (i >= warm - 1 && i < candles.length - 1) {
      const r = evaluateAt(s.root, cache, i, {}, b.closeTime)
      const fire = r.satisfied === true && (cfg.triggerOn === 'level' || prevSat === false)
      if (r.satisfied !== null) prevSat = r.satisfied
      if (!pos && fire) pendingEntry = true
      if (pos && s.exit) { const x = evaluateAt(s.exit, cache, i, {}, b.closeTime); if (x.satisfied === true) pendingExit = true }
    }
    equity.push([b.closeTime, mtm(b.close)])
  }
  const last = candles[candles.length - 1]
  if (pos && last) close(last.closeTime, last.close, 'end_of_data')
  if (last && equity.length) equity[equity.length - 1] = [last.closeTime, cash]
  let peak = cfg.initialCapital, mdd = 0
  for (const [, e] of equity) { peak = Math.max(peak, e); mdd = Math.max(mdd, peak > 0 ? ((peak - e) / peak) * 100 : 0) }
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl <= 0)
  const gw = wins.reduce((a, t) => a + t.pnl, 0), gl = -losses.reduce((a, t) => a + t.pnl, 0)
  const first = candles[warm - 1] ?? candles[0]
  const finalEquity = equity.length ? equity[equity.length - 1]![1] : cfg.initialCapital
  return {
    kind: 'HISTORICAL_BACKTEST', bars: candles.length, warmupBars: warm, from: candles[0]?.openTime ?? null, to: last?.closeTime ?? null,
    trades, equity,
    metrics: {
      totalReturnPct: ((finalEquity - cfg.initialCapital) / cfg.initialCapital) * 100,
      maxDrawdownPct: mdd, trades: trades.length,
      winRatePct: trades.length ? (wins.length / trades.length) * 100 : null,
      avgWin: wins.length ? gw / wins.length : null, avgLoss: losses.length ? -gl / losses.length : null,
      profitFactor: gl > 0 ? gw / gl : wins.length ? null : null,
      exposurePct: candles.length ? (barsIn / candles.length) * 100 : 0,
      benchmarkReturnPct: first && last ? ((last.close - first.close) / first.close) * 100 : null,
      feesTotal, fundingTotal, finalEquity,
    },
    assumptions: [
      'Historical simulation on venue candles; not an exchange fill. Past performance does not guarantee future returns.',
      `Signals on completed-candle closes; fills at the next candle open with ${cfg.slippageBps} bps adverse slippage.`,
      `Fees ${(cfg.feeRate * 100).toFixed(3)}% per side (assumption).`,
      'Stop and take-profit are checked on candle high/low; if both touch in one candle the stop is assumed first; gaps fill at the open.',
      cfg.fundingPctPer8h ? `Funding assumed constant at ${cfg.fundingPctPer8h}% per 8h.` : 'No funding applied.',
      `First ${warm} candles used for indicator warm-up (no trades).`,
    ],
  }
}

export function backtestCsv(r: BacktestResult): string {
  const rows = [['entryTime', 'entryPrice', 'exitTime', 'exitPrice', 'quantity', 'side', 'pnl', 'pnlPct', 'fees', 'funding', 'exitReason'].join(',')]
  for (const t of r.trades) rows.push([new Date(t.entryTime).toISOString(), t.entryPrice.toFixed(4), new Date(t.exitTime).toISOString(), t.exitPrice.toFixed(4), t.quantity.toFixed(8), t.side, t.pnl.toFixed(4), t.pnlPct.toFixed(4), t.fees.toFixed(4), t.funding.toFixed(4), t.exitReason].join(','))
  return rows.join('\n')
}
