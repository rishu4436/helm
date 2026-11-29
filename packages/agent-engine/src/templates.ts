import type { Node, Operand, Strategy } from './schema'
import { STRATEGY_VERSION } from './schema'
import type { Timeframe } from './candles'

export interface TemplateParam { key: string; label: string; type: 'number' | 'timeframe'; default: number | string; min?: number; max?: number; unit?: string }
export interface StrategyTemplate {
  id: string
  category: 'sentinel' | 'strategy' | 'guardian' | 'portfolio'
  name: string
  description: string
  params: TemplateParam[]
  /** Suggested defaults: monitoring trigger semantics and whether the template can prepare an order. */
  triggerOn: 'edge' | 'level'
  canPrepareOrder: boolean
  defaultSide?: 'BUY' | 'SELL'
  needsPosition?: boolean
  needsPerp?: boolean
  calculation: string
  limitations: string
  build(p: Record<string, number | string>): Node
}

const c = (value: number): Operand => ({ kind: 'const', value })
const price: Operand = { kind: 'price', field: 'close' }
const R = (left: Operand, op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'crosses_above' | 'crosses_below', right: Operand, label?: string, multiplier = 1): Node => ({ type: 'rule', left, op, right, multiplier, ...(label ? { label } : {}) })
const AND = (...children: Node[]): Node => ({ type: 'group', op: 'and', children })
const n = (p: Record<string, number | string>, k: string) => Number(p[k])
const TF: TemplateParam = { key: 'timeframe', label: 'Candle timeframe', type: 'timeframe', default: '15m' }

export const TEMPLATES: StrategyTemplate[] = [
  // ---------------- Sentinel ----------------
  { id: 'price_threshold', category: 'sentinel', name: 'Price threshold', description: 'Alert when the price is above (or below) a level.', triggerOn: 'level', canPrepareOrder: false,
    params: [TF, { key: 'level', label: 'Price level', type: 'number', default: 100000, min: 0 }, { key: 'direction', label: '1 = above, -1 = below', type: 'number', default: 1, min: -1, max: 1 }],
    calculation: 'Completed-candle close compared with the level.', limitations: 'Level condition: with re-arming it fires again only after the price has been on the other side.',
    build: p => R(price, n(p, 'direction') >= 0 ? 'gt' : 'lt', c(n(p, 'level'))) },
  { id: 'pct_move', category: 'sentinel', name: 'Percentage move', description: 'Alert on a move of X% over N candles.', triggerOn: 'edge', canPrepareOrder: false,
    params: [TF, { key: 'pct', label: 'Move %', type: 'number', default: 3, min: 0.1, max: 50 }, { key: 'bars', label: 'Over N candles', type: 'number', default: 4, min: 1, max: 200 }],
    calculation: '|close / close[N bars ago] − 1| × 100 ≥ X (either direction).', limitations: 'Measured on completed candles only.',
    build: p => ({ type: 'group', op: 'or', children: [R({ kind: 'pct_change', period: n(p, 'bars') }, 'gte', c(n(p, 'pct'))), R({ kind: 'pct_change', period: n(p, 'bars') }, 'lte', c(-n(p, 'pct')))] }) },
  { id: 'volume_spike', category: 'sentinel', name: 'Volume spike', description: 'Alert when volume exceeds its average by a multiple.', triggerOn: 'edge', canPrepareOrder: false,
    params: [TF, { key: 'mult', label: 'Multiple of average', type: 'number', default: 2, min: 1.1, max: 20 }, { key: 'period', label: 'Average length', type: 'number', default: 20, min: 2, max: 200 }],
    calculation: 'volume > multiple × SMA(volume, period).', limitations: 'Venue-reported base-asset volume.',
    build: p => R({ kind: 'volume' }, 'gt', { kind: 'sma', period: n(p, 'period'), source: 'volume' }, undefined, n(p, 'mult')) },
  { id: 'volatility_change', category: 'sentinel', name: 'Volatility change', description: 'Alert when realised volatility rises above a threshold.', triggerOn: 'edge', canPrepareOrder: false,
    params: [TF, { key: 'pct', label: 'Volatility % per candle', type: 'number', default: 1, min: 0.01, max: 50 }, { key: 'period', label: 'Window', type: 'number', default: 20, min: 2, max: 200 }],
    calculation: 'Population standard deviation of simple candle returns over the window, in %.', limitations: 'Backward-looking; not a forecast.',
    build: p => R({ kind: 'volatility', period: n(p, 'period') }, 'gt', c(n(p, 'pct'))) },
  { id: 'funding_threshold', category: 'sentinel', name: 'Funding-rate threshold', description: 'Alert when the perpetual funding rate exceeds a level.', triggerOn: 'edge', canPrepareOrder: false, needsPerp: true,
    params: [TF, { key: 'rate', label: 'Funding rate % (per interval)', type: 'number', default: 0.03, min: -5, max: 5 }],
    calculation: 'Venue-reported last funding rate × 100.', limitations: 'Perpetuals only. Funding is read at evaluation time; it is not reconstructed historically.',
    build: p => R({ kind: 'funding_rate' }, 'gt', c(n(p, 'rate'))) },
  // ---------------- Strategy ----------------
  { id: 'price_breakout', category: 'strategy', name: 'Price breakout', description: 'Close crosses above a fixed level.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'level', label: 'Breakout level', type: 'number', default: 100000, min: 0 }],
    calculation: 'close[t−1] ≤ level AND close[t] > level (completed candles).', limitations: 'A single candle close above the level; false breakouts happen.',
    build: p => R(price, 'crosses_above', c(n(p, 'level'))) },
  { id: 'price_breakdown', category: 'strategy', name: 'Price breakdown', description: 'Close crosses below a fixed level.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'SELL',
    params: [TF, { key: 'level', label: 'Breakdown level', type: 'number', default: 50000, min: 0 }],
    calculation: 'close[t−1] ≥ level AND close[t] < level.', limitations: 'Selling spot requires holding the asset; shorting requires a perpetual account.',
    build: p => R(price, 'crosses_below', c(n(p, 'level'))) },
  { id: 'volume_breakout', category: 'strategy', name: 'Volume-confirmed breakout', description: 'Close crosses above a level with volume above average.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'level', label: 'Breakout level', type: 'number', default: 100000, min: 0 }, { key: 'mult', label: 'Volume multiple of SMA20', type: 'number', default: 1.5, min: 1, max: 20 }, { key: 'rsiMax', label: 'RSI must be below', type: 'number', default: 70, min: 1, max: 100 }],
    calculation: 'close crosses above level AND RSI14 < rsiMax AND volume > mult × SMA20(volume).', limitations: 'All three must hold on the same completed candle.',
    build: p => AND(R(price, 'crosses_above', c(n(p, 'level'))), R({ kind: 'rsi', period: 14 }, 'lt', c(n(p, 'rsiMax'))), R({ kind: 'volume' }, 'gt', { kind: 'sma', period: 20, source: 'volume' }, undefined, n(p, 'mult'))) },
  { id: 'ma_crossover', category: 'strategy', name: 'Moving-average crossover', description: 'Fast SMA crosses above slow SMA.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'fast', label: 'Fast SMA', type: 'number', default: 20, min: 2, max: 200 }, { key: 'slow', label: 'Slow SMA', type: 'number', default: 50, min: 3, max: 200 }],
    calculation: 'SMA(fast)[t−1] ≤ SMA(slow)[t−1] AND SMA(fast)[t] > SMA(slow)[t].', limitations: 'Lagging indicator; whipsaws in ranging markets.',
    build: p => R({ kind: 'sma', period: n(p, 'fast'), source: 'close' }, 'crosses_above', { kind: 'sma', period: n(p, 'slow'), source: 'close' }) },
  { id: 'ema_crossover', category: 'strategy', name: 'EMA crossover', description: 'Fast EMA crosses above slow EMA.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'fast', label: 'Fast EMA', type: 'number', default: 12, min: 2, max: 200 }, { key: 'slow', label: 'Slow EMA', type: 'number', default: 26, min: 3, max: 200 }],
    calculation: 'EMA α = 2/(n+1), seeded with the SMA of the first n closes; 3n warm-up bars.', limitations: 'EMA values depend slightly on the history window (seed).',
    build: p => R({ kind: 'ema', period: n(p, 'fast') }, 'crosses_above', { kind: 'ema', period: n(p, 'slow') }) },
  { id: 'rsi_threshold', category: 'strategy', name: 'RSI threshold', description: 'RSI below an oversold level.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'period', label: 'RSI period', type: 'number', default: 14, min: 2, max: 100 }, { key: 'level', label: 'RSI below', type: 'number', default: 30, min: 1, max: 99 }],
    calculation: "Wilder's RSI.", limitations: 'Oversold can stay oversold.',
    build: p => R({ kind: 'rsi', period: n(p, 'period') }, 'lt', c(n(p, 'level'))) },
  { id: 'rsi_cross', category: 'strategy', name: 'RSI crossover', description: 'RSI crosses back above a level (recovery from oversold).', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'period', label: 'RSI period', type: 'number', default: 14, min: 2, max: 100 }, { key: 'level', label: 'Cross above', type: 'number', default: 30, min: 1, max: 99 }],
    calculation: "Wilder's RSI crossing the level between consecutive completed candles.", limitations: 'Lagging; confirm with price.',
    build: p => R({ kind: 'rsi', period: n(p, 'period') }, 'crosses_above', c(n(p, 'level'))) },
  { id: 'macd_crossover', category: 'strategy', name: 'MACD crossover', description: 'MACD line crosses above its signal line.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF],
    calculation: 'MACD = EMA12 − EMA26; signal = EMA9(MACD); cross between consecutive completed candles.', limitations: 'Needs ~105 candles of history to warm up.',
    build: () => R({ kind: 'macd', line: 'macd', fast: 12, slow: 26, signal: 9 }, 'crosses_above', { kind: 'macd', line: 'signal', fast: 12, slow: 26, signal: 9 }) },
  { id: 'bollinger_reversion', category: 'strategy', name: 'Bollinger Bands re-entry', description: 'Close crosses back above the lower band.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'period', label: 'Period', type: 'number', default: 20, min: 5, max: 200 }, { key: 'k', label: 'Std devs', type: 'number', default: 2, min: 0.5, max: 4 }],
    calculation: 'Bands = SMA(n) ± k × population σ(n).', limitations: 'Bands widen in trends; re-entry is not a reversal guarantee.',
    build: p => R(price, 'crosses_above', { kind: 'bollinger', band: 'lower', period: n(p, 'period'), k: n(p, 'k') }) },
  { id: 'trend_following', category: 'strategy', name: 'Trend following', description: 'EMA20 crosses above EMA50 while price is above EMA200.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF],
    calculation: 'EMA20 crosses above EMA50 AND close > EMA200.', limitations: 'Needs 600 candles (EMA200 warm-up); late entries by design.',
    build: () => AND(R({ kind: 'ema', period: 20 }, 'crosses_above', { kind: 'ema', period: 50 }), R(price, 'gt', { kind: 'ema', period: 200 })) },
  { id: 'mean_reversion', category: 'strategy', name: 'Mean reversion', description: 'Close below the lower Bollinger band with RSI oversold.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'rsi', label: 'RSI below', type: 'number', default: 30, min: 1, max: 99 }],
    calculation: 'close < lower Bollinger(20, 2) AND RSI14 < level.', limitations: 'Catching falling knives is possible; use a stop.',
    build: p => AND(R(price, 'lt', { kind: 'bollinger', band: 'lower', period: 20, k: 2 }), R({ kind: 'rsi', period: 14 }, 'lt', c(n(p, 'rsi')))) },
  { id: 'pullback_entry', category: 'strategy', name: 'Pullback entry', description: 'In an uptrend (close > EMA50), the candle low touches EMA20.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF],
    calculation: 'close > EMA50 AND low ≤ EMA20.', limitations: 'Trend can end at the pullback.',
    build: () => AND(R(price, 'gt', { kind: 'ema', period: 50 }), R({ kind: 'price', field: 'low' }, 'lte', { kind: 'ema', period: 20 })) },
  { id: 'support_resistance', category: 'strategy', name: 'Support / resistance break', description: 'Close crosses above the highest high of the previous N candles.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'BUY',
    params: [TF, { key: 'bars', label: 'Lookback candles', type: 'number', default: 20, min: 2, max: 200 }],
    calculation: 'Resistance = highest high of the previous N completed candles (excluding the current one).', limitations: 'Rolling levels, not hand-drawn ones.',
    build: p => R(price, 'gt', { kind: 'highest', period: n(p, 'bars') }) },
  { id: 'dca', category: 'strategy', name: 'Scheduled DCA', description: 'Prepare a fixed buy once a day at a set UTC hour.', triggerOn: 'level', canPrepareOrder: true, defaultSide: 'BUY',
    params: [{ key: 'hour', label: 'Hour (UTC)', type: 'number', default: 9, min: 0, max: 23 }],
    calculation: 'hour_utc = H; re-arms when the hour passes; 20 h cooldown.', limitations: 'Each buy is still a proposal that you approve.',
    build: p => R({ kind: 'time', metric: 'hour_utc' }, 'eq', c(n(p, 'hour'))) },
  { id: 'funding_strategy', category: 'strategy', name: 'Funding-rate fade', description: 'Prepare a short when funding is extremely positive.', triggerOn: 'edge', canPrepareOrder: true, defaultSide: 'SELL', needsPerp: true,
    params: [TF, { key: 'rate', label: 'Funding above %', type: 'number', default: 0.05, min: 0, max: 5 }],
    calculation: 'Venue last funding rate × 100 crosses above the threshold (between evaluations).', limitations: 'Perpetual accounts only; funding can stay high.',
    build: p => R({ kind: 'funding_rate' }, 'crosses_above', c(n(p, 'rate'))) },
  { id: 'take_profit_monitor', category: 'strategy', name: 'Take-profit monitor', description: 'Prepare a reduce-only close when position PnL reaches X%.', triggerOn: 'edge', canPrepareOrder: true, needsPosition: true, needsPerp: true,
    params: [{ key: 'pct', label: 'PnL % ≥', type: 'number', default: 5, min: 0.1, max: 500 }],
    calculation: 'Unrealised PnL ÷ entry notional × 100, from the venue position.', limitations: 'Perpetual positions with venue-reported entry price.',
    build: p => R({ kind: 'position', metric: 'pnl_pct' }, 'gte', c(n(p, 'pct'))) },
  { id: 'stop_loss_monitor', category: 'strategy', name: 'Stop-loss monitor', description: 'Prepare a reduce-only close when position PnL falls to −X%.', triggerOn: 'edge', canPrepareOrder: true, needsPosition: true, needsPerp: true,
    params: [{ key: 'pct', label: 'Loss % ≥', type: 'number', default: 3, min: 0.1, max: 100 }],
    calculation: 'Unrealised PnL % ≤ −X.', limitations: 'A monitor is not a resting stop: it cannot act while the worker is offline. Use a protective stop for that.',
    build: p => R({ kind: 'position', metric: 'pnl_pct' }, 'lte', c(-n(p, 'pct'))) },
  // ---------------- Guardian ----------------
  { id: 'missing_stop', category: 'guardian', name: 'Missing protective stop', description: 'Flag positions without a verified stop and prepare one.', triggerOn: 'edge', canPrepareOrder: true,
    params: [{ key: 'stopPct', label: 'Suggested stop %', type: 'number', default: 3, min: 0.1, max: 50 }],
    calculation: 'Counts open positions whose venue open orders contain no reduce-only stop.', limitations: 'A stop is not a guaranteed maximum loss (gaps, slippage).',
    build: () => R({ kind: 'portfolio', metric: 'unprotected_positions' }, 'gt', c(0)) },
  { id: 'excess_leverage', category: 'guardian', name: 'Excessive leverage', description: 'Flag positions above a leverage limit.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'max', label: 'Max leverage', type: 'number', default: 5, min: 1, max: 100 }],
    calculation: 'Highest venue-reported position leverage.', limitations: 'Only where the venue reports leverage.',
    build: p => R({ kind: 'portfolio', metric: 'max_leverage' }, 'gt', c(n(p, 'max'))) },
  { id: 'concentration', category: 'guardian', name: 'Concentration limit', description: 'Flag when one asset exceeds X% of gross exposure.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'pct', label: 'Max single-asset %', type: 'number', default: 60, min: 5, max: 100 }],
    calculation: 'Largest asset gross USD exposure ÷ total gross exposure × 100 (HELM portfolio aggregation).', limitations: 'Unvalued assets are excluded and listed.',
    build: p => R({ kind: 'portfolio', metric: 'max_concentration_pct' }, 'gt', c(n(p, 'pct'))) },
  { id: 'drawdown', category: 'guardian', name: 'Drawdown alert', description: 'Flag when equity falls X% from its observed peak.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'pct', label: 'Drawdown %', type: 'number', default: 5, min: 0.1, max: 100 }],
    calculation: 'Peak = highest equity this agent has observed; drawdown = (peak − equity) ÷ peak × 100.', limitations: 'Peak starts when the agent starts.',
    build: p => R({ kind: 'portfolio', metric: 'drawdown_pct' }, 'gte', c(n(p, 'pct'))) },
  { id: 'margin_utilization', category: 'guardian', name: 'Margin utilisation', description: 'Flag when margin used exceeds X% of equity.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'pct', label: 'Max margin %', type: 'number', default: 50, min: 1, max: 100 }],
    calculation: 'Venue margin used ÷ equity × 100.', limitations: 'Only accounts that report equity and margin.',
    build: p => R({ kind: 'portfolio', metric: 'margin_utilization_pct' }, 'gt', c(n(p, 'pct'))) },
  { id: 'liquidation_proximity', category: 'guardian', name: 'Liquidation proximity', description: 'Flag when mark price is within X% of liquidation.', triggerOn: 'edge', canPrepareOrder: true, needsPosition: true, needsPerp: true,
    params: [{ key: 'pct', label: 'Within %', type: 'number', default: 10, min: 0.5, max: 90 }],
    calculation: '|mark − liquidation| ÷ mark × 100 from the venue position.', limitations: 'Only when the venue reports a liquidation price.',
    build: p => R({ kind: 'position', metric: 'liquidation_distance_pct' }, 'lt', c(n(p, 'pct'))) },
  // ---------------- Portfolio ----------------
  { id: 'allocation_drift', category: 'portfolio', name: 'Allocation drift', description: 'Flag when the largest holding drifts above a target share.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'pct', label: 'Target max %', type: 'number', default: 50, min: 5, max: 100 }],
    calculation: 'Largest asset share of gross exposure vs target.', limitations: 'Rebalancing is proposed as separate, non-atomic orders.',
    build: p => R({ kind: 'portfolio', metric: 'max_concentration_pct' }, 'gt', c(n(p, 'pct'))) },
  { id: 'stable_allocation', category: 'portfolio', name: 'Stablecoin allocation', description: 'Flag when stablecoins fall below X% of the portfolio.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'pct', label: 'Min stablecoin %', type: 'number', default: 20, min: 0, max: 100 }],
    calculation: 'USDT/USDC/FDUSD/USD balances ÷ net liquidation × 100.', limitations: 'Stablecoins valued at par.',
    build: p => R({ kind: 'portfolio', metric: 'stable_pct' }, 'lt', c(n(p, 'pct'))) },
  { id: 'equity_change', category: 'portfolio', name: 'Equity change', description: 'Flag when equity falls below a USD level.', triggerOn: 'edge', canPrepareOrder: false,
    params: [{ key: 'usd', label: 'Equity below $', type: 'number', default: 5000, min: 0 }],
    calculation: 'HELM net liquidation value (public-price valuation).', limitations: 'Unvalued assets excluded.',
    build: p => R({ kind: 'portfolio', metric: 'equity_usd' }, 'lt', c(n(p, 'usd'))) },
]

export const templateById = (id: string) => TEMPLATES.find(t => t.id === id)

export function buildFromTemplate(id: string, params: Record<string, number | string> = {}): Strategy {
  const t = templateById(id)
  if (!t) throw new Error(`Unknown template ${id}`)
  const p: Record<string, number | string> = {}
  for (const d of t.params) {
    let v = params[d.key] ?? d.default
    if (d.type === 'number') {
      const x = Number(v)
      if (!Number.isFinite(x)) throw new Error(`${d.label} must be a number`)
      if (d.min !== undefined && x < d.min) throw new Error(`${d.label} must be ≥ ${d.min}`)
      if (d.max !== undefined && x > d.max) throw new Error(`${d.label} must be ≤ ${d.max}`)
      v = x
    }
    p[d.key] = v
  }
  const tf = (typeof p.timeframe === 'string' ? p.timeframe : '15m') as Timeframe
  return { version: STRATEGY_VERSION, timeframe: tf, root: t.build(p), template: { id, params: p } }
}
