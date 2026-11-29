import { countRules, depth, requiredBars, usesKinds } from './evaluate'
import { TF_MS } from './candles'
import { LIMITS, type AgentPolicy, type Node } from './schema'

export interface PolicyCheck { ok: boolean; errors: string[]; warnings: string[]; requiredBars: number; accountData: boolean }

const ACCOUNT_KINDS = ['portfolio', 'position']

function structural(n: Node, errors: string[]) {
  if (n.type === 'group') { n.children.forEach(c => structural(c, errors)); return }
  if (n.left.kind === 'const' && n.right.kind === 'const') errors.push('A rule cannot compare two fixed numbers')
  if (n.op.startsWith('crosses') && n.left.kind === 'time') errors.push('Time conditions cannot use "crosses"')
}

/**
 * Semantic validation on top of the Zod schema: complexity bounds, evaluation frequency, financial limits,
 * category/product consistency. Errors block activation; warnings must be shown to the user before activation.
 */
export function validatePolicy(p: AgentPolicy, ctx: { product?: 'spot' | 'perp' | 'stock' | null; canTrade?: boolean; environment?: string } = {}): PolicyCheck {
  const errors: string[] = [], warnings: string[] = []
  const roots = [p.strategy.root, ...(p.strategy.exit ? [p.strategy.exit] : [])]
  for (const r of roots) {
    if (depth(r) > LIMITS.maxDepth) errors.push(`Condition nesting is deeper than ${LIMITS.maxDepth} levels`)
    if (countRules(r) > LIMITS.maxRules) errors.push(`More than ${LIMITS.maxRules} rules`)
    structural(r, errors)
  }
  const need = requiredBars(p.strategy)
  const accountData = roots.some(r => usesKinds(r, ACCOUNT_KINDS))
  const usesMarket = roots.some(r => usesKinds(r, ['price', 'volume', 'sma', 'ema', 'rsi', 'macd', 'bollinger', 'atr', 'highest', 'lowest', 'pct_change', 'volatility', 'funding_rate']))
  if (usesMarket && !p.instrument) errors.push('Choose an instrument for market conditions')
  if (roots.some(r => usesKinds(r, ['funding_rate'])) && p.instrument?.product !== 'perp') errors.push('Funding-rate conditions need a perpetual instrument')
  if (accountData && p.monitoring.intervalSec < 60) errors.push('Account-based conditions are evaluated at most once a minute (exchange API quotas)')
  const tfMs = TF_MS[p.strategy.timeframe]
  if (usesMarket && p.monitoring.intervalSec * 1000 > tfMs * 4) warnings.push('The evaluation interval is much longer than the candle timeframe; some candles will not be evaluated live (they are still checked for gaps)')
  if (p.monitoring.expiresAt && p.monitoring.startAt && Date.parse(p.monitoring.expiresAt) <= Date.parse(p.monitoring.startAt)) errors.push('Expiration must be after the start time')
  if (p.monitoring.expiresAt && Date.parse(p.monitoring.expiresAt) <= Date.now()) errors.push('Expiration is in the past')

  const proposes = p.mode === 'approval' || p.mode === 'simulation'
  if (proposes && !p.action) errors.push('Approval-required and simulation modes need an action (what HELM should prepare)')
  if (p.action) {
    const a = p.action
    if (a.leverage > p.limits.maxLeverage) errors.push(`Leverage ${a.leverage}x exceeds the agent's maximum ${p.limits.maxLeverage}x`)
    if (p.instrument?.product === 'spot' && a.leverage !== 1) errors.push('Spot orders cannot use leverage')
    if (a.leverage > 3) warnings.push(`High leverage (${a.leverage}x): losses are multiplied and liquidation is closer`)
    if (a.sizing.type === 'notional' && Number(a.sizing.value) > Number(p.limits.maxOrderNotionalUsd)) errors.push(`Order size $${a.sizing.value} exceeds the agent's maximum order $${p.limits.maxOrderNotionalUsd}`)
    if (a.sizing.type === 'notional' && Number(a.sizing.value) <= 0) errors.push('Order size must be positive')
    if (a.kind === 'entry' && !a.stopLossPct) warnings.push('No protective stop configured: the position would be UNPROTECTED after entry')
    if (a.stopLossPct) warnings.push('A protective stop does not guarantee a maximum loss: stops can slip or fail in fast markets')
    if (a.kind === 'entry' && a.side === 'SELL' && p.instrument?.product === 'spot') warnings.push('A spot SELL needs the asset in the account; HELM never borrows')
    if ((a.kind === 'reduce' || a.kind === 'close') && p.instrument?.product !== 'perp') errors.push('Reduce/close actions are for perpetual positions')
    if (ctx.canTrade === false && p.mode === 'approval') warnings.push('This account cannot currently trade; proposals will be blocked until the connection is healthy')
  }
  if (p.mode === 'monitor' && p.action) warnings.push('Monitor-only: the action is ignored; HELM will only notify you')
  if (p.mode === 'simulation') warnings.push('Simulation mode trades only an isolated HELM ledger; every result is labelled SIMULATED and nothing reaches an exchange')
  if (p.monitoring.triggerOn === 'level' && !p.monitoring.rearm && p.monitoring.cooldownSec < 300) warnings.push('A level trigger without re-arming and with a short cooldown can fire repeatedly while the condition holds')
  if (ctx.environment && !['demo', 'paper', 'simulated', 'sandbox_static'].includes(ctx.environment)) errors.push('Agents only run on Demo, Paper, Sandbox or Simulated accounts')
  if (ctx.environment === 'sandbox_static' && p.mode === 'approval') warnings.push('Coinbase static sandbox returns canned responses; fills are not real simulated fills')
  return { ok: errors.length === 0, errors, warnings, requiredBars: need, accountData }
}

/** Plain-language summary of what the agent will monitor and is permitted to prepare (shown before activation). */
export function summarisePolicy(p: AgentPolicy, describe: (n: Node) => string): string[] {
  const out: string[] = []
  out.push(`Monitors ${p.instrument ? `${p.instrument.asset} ${p.instrument.product}` : 'your account'} on ${p.strategy.timeframe} candles every ${p.monitoring.intervalSec}s`)
  out.push(`Condition: ${describe(p.strategy.root)} (${p.monitoring.triggerOn === 'edge' ? 'fires on a new crossing only' : 'fires while true, re-arming after it resets'})`)
  out.push(`At most ${p.monitoring.maxTriggers} triggers, ${p.monitoring.cooldownSec}s cooldown, ${p.limits.maxDailyProposals} proposals per day`)
  if (p.mode === 'monitor') out.push('Monitor-only: notifies you; prepares nothing')
  if (p.mode === 'advisory') out.push('Advisory: explains what happened and suggests possible actions; prepares no order')
  if (p.mode === 'approval' && p.action) out.push(`Prepares a ${p.action.side === 'BUY' ? 'long/buy' : 'short/sell'} proposal of ${p.action.sizing.type === 'notional' ? `$${p.action.sizing.value}` : `${p.action.sizing.value} (${p.action.sizing.type})`}${p.action.leverage > 1 ? ` at ${p.action.leverage}x` : ''}${p.action.stopLossPct ? ` with a ${p.action.stopLossPct}% protective stop` : ''}. Nothing is executed until you review a fresh preview and confirm it.`)
  if (p.mode === 'simulation') out.push('Simulation: trades automatically on an isolated HELM SIMULATED ledger only — never on an exchange')
  out.push('Activation does not authorise any future exchange order.')
  out.push('Pausing or deleting the agent never cancels existing exchange orders or protective stops.')
  if (p.monitoring.expiresAt) out.push(`Expires ${p.monitoring.expiresAt}`)
  return out
}

export const describeTree = (n: Node, d: (r: Extract<Node, { type: 'rule' }>) => string): string => n.type === 'rule' ? d(n) : `(${n.children.map(c => describeTree(c, d)).join(n.op === 'and' ? ' AND ' : ' OR ')})`
