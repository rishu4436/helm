'use client'
import { useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { ist, usd } from '@/lib/format'
import { Btn, Card, Field, PageHeader, Segmented, Stat } from '../../../ui'
import { EquityChart, type Template } from '../parts'

interface Result { id: string; label: string; source: string; bars: number; warmupBars: number; from: number | null; to: number | null; metrics: Record<string, number | null>; trades: Array<{ entryTime: number; entryPrice: number; exitTime: number; exitPrice: number; quantity: number; side: string; pnl: number; pnlPct: number; fees: number; exitReason: string }>; equity: Array<[number, number]>; assumptions: string[] }

export default function BacktestPage() { return <Suspense fallback={null}><Lab /></Suspense> }

function Lab() {
  const sp = useSearchParams()
  const agentId = sp.get('agent')
  const tpl = useApi<{ templates: Template[]; timeframes: string[] }>('/v1/agents/templates')
  const [cfg, setCfg] = useState({ provider: 'binance' as 'binance' | 'bybit', product: 'spot' as 'spot' | 'perp', asset: 'BTC', timeframe: '1h', days: 30, templateId: 'ema_crossover', params: {} as Record<string, number>, capital: 10000, pct: 10, direction: 'long' as 'long' | 'short', leverage: 1, fee: 0.1, slippage: 5, sl: '', tp: '', funding: 0 })
  const [strategyOverride, setOverride] = useState<Record<string, unknown> | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [res, setRes] = useState<Result | null>(null)
  const set = <K extends keyof typeof cfg>(k: K, v: (typeof cfg)[K]) => setCfg(x => ({ ...x, [k]: v }))
  const usable = (tpl.data?.templates ?? []).filter(t => t.category === 'strategy' && !t.needsPosition && t.id !== 'funding_strategy')
  const t = usable.find(x => x.id === cfg.templateId)
  useEffect(() => {
    if (!agentId) return
    api<{ policy: Record<string, any>; agent: { accountId: string } }>(`/v1/agents/${agentId}`).then(r => {
      setOverride(r.policy.strategy); setCfg(x => ({ ...x, asset: r.policy.instrument?.asset ?? x.asset, product: r.policy.instrument?.product ?? x.product, timeframe: r.policy.strategy.timeframe, direction: r.policy.action?.side === 'SELL' ? 'short' : 'long', sl: r.policy.action?.stopLossPct ? String(r.policy.action.stopLossPct) : '' }))
    }).catch(() => setErr('Could not load agent strategy'))
  }, [agentId])
  async function run() {
    setBusy(true); setErr(null); setRes(null)
    try {
      const strategy = strategyOverride ?? (await api<{ strategy: Record<string, unknown> }>('/v1/agents/strategy-from-template', { method: 'POST', body: { templateId: cfg.templateId, params: { ...cfg.params, timeframe: cfg.timeframe } } })).strategy
      const to = new Date(), from = new Date(Date.now() - cfg.days * 86400_000)
      setRes(await api<Result>('/v1/backtests', { method: 'POST', body: {
        provider: cfg.provider, product: cfg.product, asset: cfg.asset, timeframe: cfg.timeframe, from: from.toISOString(), to: to.toISOString(), strategy: { ...strategy, timeframe: cfg.timeframe }, agentId: agentId ?? undefined,
        config: { initialCapital: cfg.capital, sizing: { type: 'percent', value: cfg.pct }, direction: cfg.direction, leverage: cfg.product === 'spot' ? 1 : cfg.leverage, feeRate: cfg.fee / 100, slippageBps: cfg.slippage, stopLossPct: cfg.sl ? Number(cfg.sl) : null, takeProfitPct: cfg.tp ? Number(cfg.tp) : null, fundingPctPer8h: cfg.product === 'perp' ? cfg.funding : 0 },
      } }))
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Backtest failed') } finally { setBusy(false) }
  }
  function csv() {
    if (!res) return
    const rows = ['entry_time,entry_price,exit_time,exit_price,quantity,side,pnl,pnl_pct,fees,exit_reason', ...res.trades.map(x => [new Date(x.entryTime).toISOString(), x.entryPrice, new Date(x.exitTime).toISOString(), x.exitPrice, x.quantity, x.side, x.pnl.toFixed(4), x.pnlPct.toFixed(3), x.fees.toFixed(4), x.exitReason].join(','))]
    const url = URL.createObjectURL(new Blob([`# ${res.label}\n${rows.join('\n')}\n`], { type: 'text/csv' }))
    const a = document.createElement('a'); a.href = url; a.download = `helm-backtest-${res.id}.csv`; a.click(); URL.revokeObjectURL(url)
  }
  const m = res?.metrics
  return (
    <div className="space-y-6">
      <PageHeader kicker="AGENT STUDIO" title="Backtest lab" subtitle="Replay a strategy on real historical candles from the venue's public market data. Signals use completed candles only and fill at the next candle's open (no look-ahead). Results are simulated, not exchange fills." />
      <Card title="Configuration">
        <div className="grid gap-4 md:grid-cols-4">
          <Field label="Venue data"><Segmented value={cfg.provider} options={[['binance', 'Binance'], ['bybit', 'Bybit']]} onChange={v => set('provider', v)} /></Field>
          <Field label="Product"><Segmented value={cfg.product} options={[['spot', 'Spot'], ['perp', 'Perp']]} onChange={v => set('product', v)} /></Field>
          <Field label="Asset"><input className="input" value={cfg.asset} onChange={e => set('asset', e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} data-testid="bt-asset" /></Field>
          <Field label="Timeframe / days"><div className="flex gap-2"><select className="input" value={cfg.timeframe} onChange={e => set('timeframe', e.target.value)}>{(tpl.data?.timeframes ?? ['1h']).map(x => <option key={x}>{x}</option>)}</select><input className="input num w-20" type="number" min={1} max={365} value={cfg.days} onChange={e => set('days', Number(e.target.value))} data-testid="bt-days" /></div></Field>
          {strategyOverride ? <div className="text-sm text-graphite-300 md:col-span-4">Using the strategy of agent {agentId}. <button className="btn btn-quiet h-7 py-0 text-xs" onClick={() => setOverride(null)}>Use a template instead</button></div> : (
            <>
              <Field label="Strategy template"><select className="input" value={cfg.templateId} onChange={e => setCfg(x => ({ ...x, templateId: e.target.value, params: {} }))} data-testid="bt-template">{usable.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
              {t?.params.filter(p => p.type === 'number').map(p => <Field key={p.key} label={p.label}><input className="input num" type="number" step="any" value={cfg.params[p.key] ?? Number(p.default)} onChange={e => set('params', { ...cfg.params, [p.key]: Number(e.target.value) })} /></Field>)}
            </>
          )}
          <Field label="Capital (USD) / size %"><div className="flex gap-2"><input className="input num" type="number" value={cfg.capital} onChange={e => set('capital', Number(e.target.value))} /><input className="input num w-20" type="number" value={cfg.pct} onChange={e => set('pct', Number(e.target.value))} /></div></Field>
          <Field label="Direction"><Segmented value={cfg.direction} options={[['long', 'Long'], ['short', 'Short']]} onChange={v => set('direction', v)} /></Field>
          {cfg.product === 'perp' && <Field label="Leverage / funding %·8h"><div className="flex gap-2"><input className="input num" type="number" min={1} max={20} value={cfg.leverage} onChange={e => set('leverage', Number(e.target.value))} /><input className="input num" type="number" step="0.001" value={cfg.funding} onChange={e => set('funding', Number(e.target.value))} /></div></Field>}
          <Field label="Fee % / slippage bps"><div className="flex gap-2"><input className="input num" type="number" step="0.01" value={cfg.fee} onChange={e => set('fee', Number(e.target.value))} /><input className="input num" type="number" value={cfg.slippage} onChange={e => set('slippage', Number(e.target.value))} /></div></Field>
          <Field label="Stop % / take-profit %"><div className="flex gap-2"><input className="input num" placeholder="stop" value={cfg.sl} onChange={e => set('sl', e.target.value)} /><input className="input num" placeholder="tp" value={cfg.tp} onChange={e => set('tp', e.target.value)} /></div></Field>
        </div>
        <div className="mt-4 flex gap-2"><Btn variant="amber" busy={busy} onClick={run} testId="bt-run">Run backtest</Btn>{res && <Btn onClick={csv} testId="bt-csv">Export CSV</Btn>}</div>
        {err && <div className="mt-3 text-sm text-down" data-testid="bt-error">{err}</div>}
      </Card>
      {res && m && (
        <>
          <div className="rounded-xl border border-violet-400/40 bg-violet-400/5 px-4 py-3 text-sm text-violet-200" data-testid="bt-label">{res.label} · source {res.source} · {res.bars} candles ({res.warmupBars} warm-up){res.from ? ` · ${ist(new Date(res.from).toISOString())} → ${ist(new Date(res.to!).toISOString())}` : ''}</div>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6" data-testid="bt-metrics">
            <Stat label="Total return" value={`${m.totalReturnPct?.toFixed(2)}%`} tone={(m.totalReturnPct ?? 0) >= 0 ? 'text-up' : 'text-down'} sub={`buy & hold ${m.benchmarkReturnPct?.toFixed(2) ?? '—'}%`} />
            <Stat label="Max drawdown" value={`${m.maxDrawdownPct?.toFixed(2)}%`} />
            <Stat label="Trades" value={m.trades ?? 0} sub={`win rate ${m.winRatePct?.toFixed(1) ?? '—'}%`} />
            <Stat label="Profit factor" value={m.profitFactor?.toFixed(2) ?? '—'} />
            <Stat label="Exposure" value={`${m.exposurePct?.toFixed(1)}%`} />
            <Stat label="Final equity" value={usd(m.finalEquity, 0)} sub={`fees ${usd(m.feesTotal)} · funding ${usd(m.fundingTotal)}`} />
          </div>
          <Card title="Equity curve"><EquityChart points={res.equity} /></Card>
          <Card title={`Trades (${res.trades.length})`} pad={false}><table className="w-full text-sm"><thead className="text-left text-xs text-graphite-500"><tr><th className="px-3 py-2">Entry</th><th>Exit</th><th>Side</th><th>Entry px</th><th>Exit px</th><th>PnL</th><th>Reason</th></tr></thead><tbody>{res.trades.map((x, i) => <tr key={i} className="border-t border-graphite-850"><td className="px-3 py-1.5">{ist(new Date(x.entryTime).toISOString())}</td><td>{ist(new Date(x.exitTime).toISOString())}</td><td>{x.side}</td><td className="num">{usd(x.entryPrice)}</td><td className="num">{usd(x.exitPrice)}</td><td className={`num ${x.pnl >= 0 ? 'text-up' : 'text-down'}`}>{usd(x.pnl)}</td><td className="text-xs">{x.exitReason}</td></tr>)}</tbody></table></Card>
          <Card title="Assumptions"><ul className="list-disc space-y-1 pl-5 text-xs text-graphite-400">{res.assumptions.map((s, i) => <li key={i}>{s}</li>)}</ul></Card>
        </>
      )}
    </div>
  )
}
