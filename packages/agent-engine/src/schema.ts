import { z } from 'zod'
import { TIMEFRAMES } from './candles'

/**
 * HELM strategy DSL v1 — a strictly typed, versioned JSON expression tree.
 * It is data, never code: no expression strings, no eval, no user-supplied functions.
 */
export const STRATEGY_VERSION = 1
export const LIMITS = { maxDepth: 4, maxRules: 12, maxPeriod: 200, maxHistoryBars: 600 } as const

const period = z.number().int().min(1).max(LIMITS.maxPeriod)

export const MarketOperand = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('const'), value: z.number().finite() }),
  z.object({ kind: z.literal('price'), field: z.enum(['close', 'open', 'high', 'low']).default('close') }),
  z.object({ kind: z.literal('volume') }),
  z.object({ kind: z.literal('sma'), period, source: z.enum(['close', 'volume']).default('close') }),
  z.object({ kind: z.literal('ema'), period }),
  z.object({ kind: z.literal('rsi'), period: period.default(14) }),
  z.object({ kind: z.literal('macd'), line: z.enum(['macd', 'signal', 'hist']).default('macd'), fast: period.default(12), slow: period.default(26), signal: period.default(9) }),
  z.object({ kind: z.literal('bollinger'), band: z.enum(['upper', 'mid', 'lower']), period: period.default(20), k: z.number().min(0.5).max(4).default(2) }),
  z.object({ kind: z.literal('atr'), period: period.default(14) }),
  z.object({ kind: z.literal('highest'), period }),
  z.object({ kind: z.literal('lowest'), period }),
  z.object({ kind: z.literal('pct_change'), period }),
  z.object({ kind: z.literal('volatility'), period }),
  /** Latest funding rate in percent per funding interval (perpetuals only; venue-reported). */
  z.object({ kind: z.literal('funding_rate') }),
  /** Account / portfolio metrics, read from the user's own connected account by the worker. */
  z.object({ kind: z.literal('portfolio'), metric: z.enum(['equity_usd', 'gross_exposure_usd', 'max_concentration_pct', 'stable_pct', 'drawdown_pct', 'unprotected_positions', 'max_leverage', 'margin_utilization_pct', 'open_positions']) }),
  z.object({ kind: z.literal('position'), metric: z.enum(['quantity', 'notional_usd', 'unrealized_pnl_usd', 'pnl_pct', 'leverage', 'liquidation_distance_pct']) }),
  z.object({ kind: z.literal('time'), metric: z.enum(['hour_utc', 'weekday_utc', 'minute_utc']) }),
])
export type Operand = z.infer<typeof MarketOperand>

export const COMPARATORS = ['gt', 'gte', 'lt', 'lte', 'eq', 'crosses_above', 'crosses_below'] as const
export const Comparator = z.enum(COMPARATORS)

export const RuleSchema = z.object({
  type: z.literal('rule'),
  id: z.string().max(40).optional(),
  label: z.string().max(80).optional(),
  left: MarketOperand,
  op: Comparator,
  right: MarketOperand,
  /** right side is multiplied by this factor (e.g. volume > 1.5 × SMA20(volume)). */
  multiplier: z.number().positive().max(100).default(1),
})
export type Rule = z.infer<typeof RuleSchema>
export type Group = { type: 'group'; op: 'and' | 'or'; label?: string; children: Node[] }
export type Node = Rule | Group
export const NodeSchema: z.ZodType<Node, z.ZodTypeDef, unknown> = z.lazy(() => z.union([
  RuleSchema,
  z.object({ type: z.literal('group'), op: z.enum(['and', 'or']), label: z.string().max(80).optional(), children: z.array(NodeSchema).min(1).max(LIMITS.maxRules) }),
])) as z.ZodType<Node, z.ZodTypeDef, unknown>

export const StrategySchema = z.object({
  version: z.literal(STRATEGY_VERSION),
  timeframe: z.enum(TIMEFRAMES),
  root: NodeSchema,
  /** Optional exit rule (backtests / simulation): close the position when true. */
  exit: NodeSchema.optional(),
  template: z.object({ id: z.string().max(40), params: z.record(z.union([z.number(), z.string()])) }).optional(),
})
export type Strategy = z.infer<typeof StrategySchema>

const usd = z.string().regex(/^\d{1,9}(\.\d{1,8})?$/)
export const AGENT_CATEGORIES = ['sentinel', 'strategy', 'guardian', 'portfolio'] as const
export const EXECUTION_MODES = ['monitor', 'advisory', 'approval', 'simulation'] as const
export const SEVERITIES = ['info', 'notice', 'warning', 'critical'] as const

export const ActionSchema = z.object({
  kind: z.enum(['entry', 'protect', 'reduce', 'close', 'review']).default('entry'),
  side: z.enum(['BUY', 'SELL']).default('BUY'),
  sizing: z.discriminatedUnion('type', [
    z.object({ type: z.literal('notional'), value: usd }),
    z.object({ type: z.literal('quantity'), value: usd }),
    z.object({ type: z.literal('percent_capital'), value: z.number().min(0.1).max(100) }),
    z.object({ type: z.literal('fraction_position'), value: z.number().min(0.01).max(1) }),
  ]).default({ type: 'notional', value: '100' }),
  leverage: z.number().min(1).max(20).default(1),
  stopLossPct: z.number().min(0.1).max(50).nullable().default(null),
  takeProfitPct: z.number().min(0.1).max(500).nullable().default(null),
  orderType: z.literal('MARKET').default('MARKET'),
})
export type AgentAction = z.infer<typeof ActionSchema>

export const AgentPolicySchema = z.object({
  category: z.enum(AGENT_CATEGORIES),
  objective: z.enum(['market_monitoring', 'trading_strategy', 'portfolio_protection', 'portfolio_monitoring', 'custom']),
  /** HELM TradingAccount id owned by the user (validated server-side). */
  accountId: z.string().min(1).max(64),
  instrument: z.object({ asset: z.string().regex(/^[A-Z0-9]{2,12}$/), product: z.enum(['spot', 'perp']), instrumentId: z.string().max(80).optional() }).nullable(),
  strategy: StrategySchema,
  mode: z.enum(EXECUTION_MODES),
  action: ActionSchema.nullable().default(null),
  limits: z.object({
    maxOrderNotionalUsd: usd.default('200'),
    maxLeverage: z.number().min(1).max(20).default(2),
    maxTotalExposureUsd: usd.default('10000'),
    maxDailyProposals: z.number().int().min(1).max(50).default(5),
    maxDailyOrders: z.number().int().min(0).max(50).default(3),
  }).default({}),
  monitoring: z.object({
    intervalSec: z.number().int().min(15).max(86_400).default(60),
    startAt: z.string().datetime().nullable().default(null),
    expiresAt: z.string().datetime().nullable().default(null),
    triggerOn: z.enum(['edge', 'level']).default('edge'),
    /** Level triggers re-arm only after the condition was false at least once. */
    rearm: z.boolean().default(true),
    cooldownSec: z.number().int().min(0).max(7 * 86_400).default(900),
    maxTriggers: z.number().int().min(1).max(1000).default(10),
    /** Debounce: condition must hold for N consecutive evaluations of new completed bars. */
    consecutive: z.number().int().min(1).max(10).default(1),
  }).default({}),
  notifications: z.object({
    channels: z.array(z.enum(['in_app', 'g2', 'telegram', 'webpush', 'email'])).max(5).default(['in_app', 'g2']),
    minSeverity: z.enum(SEVERITIES).default('notice'),
  }).default({}),
  proposalTtlSec: z.number().int().min(60).max(7 * 86_400).default(3600),
  /** Simulation mode only: isolated HELM simulated ledger starting capital (USD). */
  simCapitalUsd: usd.default('10000'),
})
export type AgentPolicy = z.infer<typeof AgentPolicySchema>
export type AgentPolicyInput = z.input<typeof AgentPolicySchema>
