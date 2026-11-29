import { aggregate, STABLE_PAR } from '@helm/portfolio'
import { supports } from '@helm/shared'
import type { LoadedAccount } from '../engine/accounts'
import { readAccount } from '../engine/portfolio'
import { priceBook } from '../engine/market'

const PROTECTIVE = new Set(['STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT_MARKET', 'TAKE_PROFIT_LIMIT'])
export interface Unprotected { instrumentId: string; side: string; quantity: string; entryPrice: string | null; markPrice: string | null }
export interface AccountMetrics {
  portfolio: Record<string, number | null>
  position: Record<string, number | null>
  unprotected: Unprotected[]
  asOf: string
  error: string | null
}

/**
 * Account-scoped metrics for Guardian / Portfolio / position conditions. Reads ONLY the agent owner's own account
 * (the LoadedAccount is resolved with the owner's userId). Missing data → null (the rule becomes "unknown"), never guessed.
 */
export async function accountMetrics(la: LoadedAccount, instrumentId: string | null, peakEquity: number | null): Promise<AccountMetrics> {
  const input = await readAccount(la)
  const prices = await priceBook()
  const p = aggregate([input], prices)
  const nlv = Number(p.netLiquidationUsd.toFixed(8))
  const gross = p.exposures.reduce((a, e) => a + Number(e.grossUsd.toFixed(8)), 0)
  const maxAsset = p.exposures.reduce((a, e) => Math.max(a, Number(e.grossUsd.toFixed(8))), 0)
  const stable = input.balances.filter(b => STABLE_PAR.has(b.asset)).reduce((a, b) => a + Number(b.total.toFixed(8)), 0)
  const open = input.positions.filter(x => !x.quantity.isZero())
  const unprotected: Unprotected[] = open.filter(x => x.product !== 'spot').filter(x => !input.openOrders.some(o => o.instrumentId === x.instrumentId && o.reduceOnly && PROTECTIVE.has(o.type)))
    .map(x => ({ instrumentId: x.instrumentId, side: x.side, quantity: x.quantity.abs().toFixed(), entryPrice: x.entryPrice?.toFixed() ?? null, markPrice: x.markPrice?.toFixed() ?? null }))
  const levs = open.map(x => (x.leverage ? Number(x.leverage.toFixed(4)) : null)).filter((x): x is number => x !== null)
  let marginPct: number | null = null
  if (supports(la.manifest, 'getEquity')) {
    try { const e = await la.adapter.getEquity(); if (e.equity && e.marginUsed && !e.equity.isZero()) marginPct = Number(e.marginUsed.div(e.equity).mul(100).toFixed(4)) } catch { /* unknown */ }
  }
  const pos = instrumentId ? open.find(x => x.instrumentId === instrumentId) : undefined
  let position: Record<string, number | null> = {}
  if (pos) {
    const qty = Number(pos.quantity.abs().toFixed(12))
    const entry = pos.entryPrice ? Number(pos.entryPrice.toFixed(8)) : null
    const mark = pos.markPrice ? Number(pos.markPrice.toFixed(8)) : null
    const upnl = pos.unrealizedPnl ? Number(pos.unrealizedPnl.toFixed(8)) : null
    const liq = pos.liquidationPrice && !pos.liquidationPrice.isZero() ? Number(pos.liquidationPrice.toFixed(8)) : null
    position = {
      quantity: qty, notional_usd: pos.notional ? Math.abs(Number(pos.notional.toFixed(8))) : mark ? qty * mark : null,
      unrealized_pnl_usd: upnl, pnl_pct: upnl !== null && entry ? (upnl / (entry * qty)) * 100 : null,
      leverage: pos.leverage ? Number(pos.leverage.toFixed(4)) : null,
      liquidation_distance_pct: liq && mark ? (Math.abs(mark - liq) / mark) * 100 : null,
    }
  }
  const peak = Math.max(peakEquity ?? 0, nlv)
  return {
    portfolio: {
      equity_usd: input.error && !nlv ? null : nlv,
      gross_exposure_usd: gross,
      max_concentration_pct: gross > 0 ? (maxAsset / gross) * 100 : null,
      stable_pct: nlv > 0 ? (stable / nlv) * 100 : null,
      drawdown_pct: peak > 0 ? ((peak - nlv) / peak) * 100 : null,
      unprotected_positions: input.error?.includes('getOpenOrders') || input.error?.includes('getPositions') ? null : unprotected.length,
      max_leverage: levs.length ? Math.max(...levs) : open.length ? null : 0,
      margin_utilization_pct: marginPct,
      open_positions: input.error?.includes('getPositions') ? null : open.length,
    },
    position, unprotected, asOf: new Date().toISOString(), error: input.error ?? null,
  }
}
