'use client'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useMemo, useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { useShell } from '../../../shell'
import { Btn, Card, EnvPill, Field, PageHeader, Segmented } from '../../../ui'
import { blankRule, CAT_LABEL, MODE_LABEL, type Node, RuleBuilder, type Template } from '../parts'

const STEPS = ['Purpose', 'Account', 'Market', 'Strategy', 'Trigger', 'Mode & action', 'Limits & alerts', 'Review & approve']
const CAT_HELP: Record<string, string> = { sentinel: 'Watches a market and alerts you. Never prepares orders unless you choose so.', strategy: 'Evaluates a rule-based strategy and prepares trade opportunities for your approval.', guardian: 'Watches your positions and risk: missing stops, leverage, drawdown, liquidation distance.', portfolio: 'Watches allocation, concentration and equity across the account.' }
const OBJECTIVE: Record<string, string> = { sentinel: 'market_monitoring', strategy: 'trading_strategy', guardian: 'portfolio_protection', portfolio: 'portfolio_monitoring' }

interface Draft {
  name: string; category: string; accountId: string; asset: string; product: 'spot' | 'perp'; accountWide: boolean
  templateId: string | null; params: Record<string, number | string>; custom: boolean; root: Node; timeframe: string
  intervalSec: number; triggerOn: 'edge' | 'level'; cooldownSec: number; maxTriggers: number; consecutive: number; rearm: boolean; startAt: string; expiresAt: string
  mode: string; actionKind: string; side: 'BUY' | 'SELL'; sizing: 'notional' | 'percent_capital'; size: string; leverage: number; stopLossPct: string; takeProfitPct: string
  maxOrderNotionalUsd: string; maxLeverage: number; maxTotalExposureUsd: string; maxDailyProposals: number; maxDailyOrders: number; proposalTtlSec: number; simCapitalUsd: string
  channels: string[]; minSeverity: string
}
const initial: Draft = {
  name: '', category: 'sentinel', accountId: '', asset: 'BTC', product: 'spot', accountWide: false, templateId: 'price_threshold', params: {}, custom: false, root: { type: 'group', op: 'and', children: [blankRule()] }, timeframe: '15m',
  intervalSec: 60, triggerOn: 'edge', cooldownSec: 900, maxTriggers: 10, consecutive: 1, rearm: true, startAt: '', expiresAt: '',
  mode: 'monitor', actionKind: 'entry', side: 'BUY', sizing: 'notional', size: '50', leverage: 1, stopLossPct: '', takeProfitPct: '',
  maxOrderNotionalUsd: '200', maxLeverage: 2, maxTotalExposureUsd: '10000', maxDailyProposals: 5, maxDailyOrders: 3, proposalTtlSec: 3600, simCapitalUsd: '10000', channels: ['in_app', 'g2'], minSeverity: 'notice',
}

export default function NewAgentPage() { return <Suspense fallback={null}><Wizard /></Suspense> }

function Wizard() {
  const router = useRouter()
  const sp = useSearchParams()
  const editId = sp.get('edit')
  const { accounts } = useShell()
  const tpl = useApi<{ templates: Template[]; timeframes: string[] }>('/v1/agents/templates')
  const [step, setStep] = useState(0)
  const [d, setD] = useState<Draft>(initial)
  const [check, setCheck] = useState<{ ok: boolean; errors: string[]; warnings: string[]; summary?: string[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [created, setCreated] = useState<{ id: string; version: number } | null>(null)
  const [approve, setApprove] = useState(false)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD(x => ({ ...x, [k]: v }))
  const inst = useApi<{ instruments: Array<{ id: string; base: string }>; marketData: boolean; provider: string }>(d.accountId && !d.accountWide ? `/v1/agents/instruments?accountId=${d.accountId}&product=${d.product}` : null)
  const templates = useMemo(() => (tpl.data?.templates ?? []).filter(t => t.category === d.category), [tpl.data, d.category])
  const t = templates.find(x => x.id === d.templateId) ?? null
  const acct = accounts.find(a => a.id === d.accountId)

  // Prefill from ?template= or load an existing agent for ?edit=
  useEffect(() => {
    const tid = sp.get('template'); const cat = sp.get('category')
    if (tid && cat) setD(x => ({ ...x, category: cat, templateId: tid }))
  }, [sp])
  useEffect(() => {
    if (!editId) return
    api<{ agent: { name: string }; policy: Record<string, any> }>(`/v1/agents/${editId}`).then(r => {
      const p = r.policy
      setD(x => ({ ...x, name: r.agent.name, category: p.category, accountId: p.accountId, asset: p.instrument?.asset ?? 'BTC', product: p.instrument?.product ?? 'spot', accountWide: !p.instrument,
        templateId: p.strategy.template?.id ?? null, params: p.strategy.template?.params ?? {}, custom: !p.strategy.template, root: p.strategy.root, timeframe: p.strategy.timeframe,
        intervalSec: p.monitoring.intervalSec, triggerOn: p.monitoring.triggerOn, cooldownSec: p.monitoring.cooldownSec, maxTriggers: p.monitoring.maxTriggers, consecutive: p.monitoring.consecutive, rearm: p.monitoring.rearm,
        startAt: p.monitoring.startAt?.slice(0, 16) ?? '', expiresAt: p.monitoring.expiresAt?.slice(0, 16) ?? '', mode: p.mode, actionKind: p.action?.kind ?? 'entry', side: p.action?.side ?? 'BUY',
        sizing: p.action?.sizing?.type === 'percent_capital' ? 'percent_capital' : 'notional', size: String(p.action?.sizing?.value ?? '50'), leverage: p.action?.leverage ?? 1, stopLossPct: p.action?.stopLossPct ? String(p.action.stopLossPct) : '', takeProfitPct: p.action?.takeProfitPct ? String(p.action.takeProfitPct) : '',
        maxOrderNotionalUsd: p.limits.maxOrderNotionalUsd, maxLeverage: p.limits.maxLeverage, maxTotalExposureUsd: p.limits.maxTotalExposureUsd, maxDailyProposals: p.limits.maxDailyProposals, maxDailyOrders: p.limits.maxDailyOrders, proposalTtlSec: p.proposalTtlSec, simCapitalUsd: p.simCapitalUsd,
        channels: p.notifications.channels, minSeverity: p.notifications.minSeverity }))
    }).catch(e => setErr(e instanceof ApiError ? e.message : 'Could not load agent'))
  }, [editId])
  // Template defaults: params, trigger semantics, suggested action.
  useEffect(() => {
    if (!t || editId) return
    setD(x => ({ ...x, params: Object.fromEntries(t.params.map(p => [p.key, x.templateId === t.id && x.params[p.key] !== undefined ? x.params[p.key]! : p.default])), triggerOn: t.triggerOn,
      product: t.needsPerp ? 'perp' : x.product, side: t.defaultSide ?? x.side,
      actionKind: t.id === 'missing_stop' ? 'protect' : t.needsPosition ? 'close' : 'entry', mode: t.canPrepareOrder ? (x.mode === 'monitor' && t.category === 'strategy' ? 'approval' : x.mode) : 'monitor',
      stopLossPct: t.id === 'missing_stop' ? String(t.params[0]?.default ?? 3) : x.stopLossPct }))
  }, [t?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!d.accountId && accounts.length) set('accountId', (accounts.find(a => a.environment === 'demo') ?? accounts[0])!.id) }, [accounts, d.accountId])

  async function strategy() {
    if (d.custom || !d.templateId) return { version: 1, timeframe: d.timeframe, root: d.root }
    const r = await api<{ strategy: Record<string, unknown> }>('/v1/agents/strategy-from-template', { method: 'POST', body: { templateId: d.templateId, params: { ...d.params, timeframe: d.timeframe } } })
    return { ...r.strategy, timeframe: d.timeframe }
  }
  async function policy() {
    const canAct = d.mode === 'approval' || d.mode === 'simulation'
    return {
      category: d.category, objective: OBJECTIVE[d.category], accountId: d.accountId, instrument: d.accountWide ? null : { asset: d.asset.toUpperCase(), product: d.product },
      strategy: await strategy(), mode: d.mode,
      action: canAct ? { kind: d.actionKind, side: d.side, sizing: d.actionKind === 'close' || d.actionKind === 'reduce' ? { type: 'fraction_position', value: 1 } : d.sizing === 'notional' ? { type: 'notional', value: d.size } : { type: 'percent_capital', value: Number(d.size) }, leverage: d.product === 'spot' ? 1 : d.leverage, stopLossPct: d.stopLossPct ? Number(d.stopLossPct) : null, takeProfitPct: d.takeProfitPct ? Number(d.takeProfitPct) : null } : null,
      limits: { maxOrderNotionalUsd: d.maxOrderNotionalUsd, maxLeverage: d.maxLeverage, maxTotalExposureUsd: d.maxTotalExposureUsd, maxDailyProposals: d.maxDailyProposals, maxDailyOrders: d.maxDailyOrders },
      monitoring: { intervalSec: d.intervalSec, startAt: d.startAt ? new Date(d.startAt).toISOString() : null, expiresAt: d.expiresAt ? new Date(d.expiresAt).toISOString() : null, triggerOn: d.triggerOn, rearm: d.rearm, cooldownSec: d.cooldownSec, maxTriggers: d.maxTriggers, consecutive: d.consecutive },
      notifications: { channels: d.channels, minSeverity: d.minSeverity }, proposalTtlSec: d.proposalTtlSec, simCapitalUsd: d.simCapitalUsd,
    }
  }
  async function validate() {
    setBusy(true); setErr(null)
    try { setCheck(await api('/v1/agents/validate', { method: 'POST', body: { policy: await policy() } })) } catch (e) { setErr(e instanceof ApiError ? e.message : 'Validation failed') } finally { setBusy(false) }
  }
  async function save() {
    setBusy(true); setErr(null)
    try {
      const body = { name: d.name.trim() || `${t?.name ?? 'Custom'} · ${d.accountWide ? 'account' : d.asset}`, policy: await policy() }
      const r = editId ? await api<{ agent: { id: string; version: number } }>(`/v1/agents/${editId}`, { method: 'PUT', body }) : await api<{ agent: { id: string; version: number } }>('/v1/agents', { method: 'POST', body })
      setCreated({ id: r.agent.id, version: r.agent.version })
    } catch (e) { setErr(e instanceof ApiError ? `${e.message}${e.reasons.length ? ` — ${e.reasons.join('; ')}` : ''}` : 'Save failed') } finally { setBusy(false) }
  }
  async function activate() {
    if (!created) return
    setBusy(true); setErr(null)
    try { await api(`/v1/agents/${created.id}/activate`, { method: 'POST', body: { approve: true, version: created.version } }); router.push(`/agents/${created.id}`) } catch (e) { setErr(e instanceof ApiError ? e.message : 'Activation failed') } finally { setBusy(false) }
  }
  useEffect(() => { if (step === 7) void validate() }, [step]) // eslint-disable-line react-hooks/exhaustive-deps

  const canAct = d.mode === 'approval' || d.mode === 'simulation'
  return (
    <div className="space-y-6">
      <PageHeader kicker="AGENT STUDIO" title={editId ? 'Edit agent (creates a new version)' : 'New agent'} subtitle="Eight short steps. Nothing runs until you approve the final summary, and no order is ever placed without your explicit confirmation." />
      <ol className="flex flex-wrap gap-1 text-xs" data-testid="wizard-steps">{STEPS.map((s, i) => <li key={s}><button className={`btn h-7 py-0 ${i === step ? 'btn-amber' : 'btn-quiet'}`} aria-pressed={i === step} onClick={() => setStep(i)} disabled={!!created}>{i + 1}. {s}</button></li>)}</ol>
      <Card title={`${step + 1}. ${STEPS[step]}`} testId={`wizard-step-${step + 1}`}>
        {step === 0 && (
          <div className="space-y-4">
            <div className="grid gap-3 md:grid-cols-4">{Object.keys(CAT_LABEL).map(c => <button key={c} className={`card p-4 text-left ${d.category === c ? 'ring-1 ring-amber-helm' : ''}`} onClick={() => setD(x => ({ ...x, category: c, templateId: (tpl.data?.templates ?? []).find(t => t.category === c)?.id ?? null, accountWide: c === 'guardian' || c === 'portfolio', custom: false }))} data-testid={`cat-${c}`}><div className="font-semibold">{CAT_LABEL[c]}</div><div className="mt-1 text-xs text-graphite-400">{CAT_HELP[c]}</div></button>)}</div>
            <Field label="Agent name"><input className="input" value={d.name} onChange={e => set('name', e.target.value)} placeholder="e.g. BTC breakout watcher" maxLength={60} data-testid="agent-name" /></Field>
          </div>
        )}
        {step === 1 && (
          <div className="space-y-2">
            {accounts.length === 0 && <p className="text-sm text-graphite-400">Connect a demo or simulated account first (Exchanges).</p>}
            {accounts.map(a => <label key={a.id} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 ${d.accountId === a.id ? 'border-amber-helm' : 'border-graphite-800'}`}><input type="radio" name="acct" checked={d.accountId === a.id} onChange={() => set('accountId', a.id)} /><span className="font-medium">{a.alias}</span><EnvPill env={a.environment} /><span className="text-xs text-graphite-500">{a.provider} · {a.products.join(', ')} · {a.state}</span></label>)}
            <p className="text-xs text-graphite-500">Agents can only use accounts you already connected to HELM. Real-money (live) accounts are not supported.</p>
          </div>
        )}
        {step === 2 && (
          <div className="space-y-4">
            {(d.category === 'guardian' || d.category === 'portfolio') && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.accountWide} onChange={e => set('accountWide', e.target.checked)} /> Watch the whole account (no single instrument)</label>}
            {!d.accountWide && (
              <div className="grid gap-4 md:grid-cols-2">
                <Field label="Product"><Segmented value={d.product} options={[['spot', 'Spot'], ['perp', 'USDT perpetual']]} onChange={v => set('product', v)} testId="product" /></Field>
                <Field label="Asset" hint={inst.data ? `${inst.data.instruments.length} USDT instruments from ${inst.data.provider}${inst.data.marketData ? '' : ' — market data for this venue is limited'}` : inst.error?.message}>
                  <input className="input" list="inst-list" value={d.asset} onChange={e => set('asset', e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12))} data-testid="asset" />
                  <datalist id="inst-list">{inst.data?.instruments.map(i => <option key={i.id} value={i.base} />)}</datalist>
                </Field>
              </div>
            )}
          </div>
        )}
        {step === 3 && (
          <div className="space-y-4">
            <Segmented value={d.custom ? 'custom' : 'template'} options={[['template', 'From template'], ['custom', 'Custom rules (no-code)']]} onChange={v => set('custom', v === 'custom')} testId="strategy-kind" />
            {!d.custom && (
              <>
                <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">{templates.map(x => <button key={x.id} className={`rounded-lg border p-3 text-left ${d.templateId === x.id ? 'border-amber-helm' : 'border-graphite-800'}`} onClick={() => set('templateId', x.id)} data-testid={`tpl-${x.id}`}><div className="font-medium">{x.name}</div><div className="text-xs text-graphite-400">{x.description}</div></button>)}</div>
                {t && (
                  <div className="space-y-3 rounded-lg border border-graphite-800 p-3">
                    <div className="grid gap-3 md:grid-cols-3">{t.params.filter(p => p.type === 'number').map(p => <Field key={p.key} label={p.label}><input className="input num" type="number" step="any" min={p.min} max={p.max} value={Number(d.params[p.key] ?? p.default)} onChange={e => set('params', { ...d.params, [p.key]: Number(e.target.value) })} data-testid={`param-${p.key}`} /></Field>)}</div>
                    <p className="text-xs text-graphite-400"><b>How it is calculated:</b> {t.calculation}</p>
                    <p className="text-xs text-graphite-500"><b>Limitations:</b> {t.limitations}</p>
                  </div>
                )}
              </>
            )}
            {d.custom && <RuleBuilder node={d.root} onChange={n => set('root', n)} />}
            <Field label="Candle timeframe"><select className="input w-40" value={d.timeframe} onChange={e => set('timeframe', e.target.value)} data-testid="timeframe">{(tpl.data?.timeframes ?? ['1m', '5m', '15m', '1h', '4h', '1d']).map(x => <option key={x}>{x}</option>)}</select></Field>
          </div>
        )}
        {step === 4 && (
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Check every (seconds)" hint="Minimum 15s. Indicators use completed candles only."><input className="input num" type="number" min={15} value={d.intervalSec} onChange={e => set('intervalSec', Number(e.target.value))} data-testid="interval" /></Field>
            <Field label="Trigger on" hint="Edge: when the condition becomes true. Level: while true (re-arms after it turns false)."><Segmented value={d.triggerOn} options={[['edge', 'Becomes true'], ['level', 'While true']]} onChange={v => set('triggerOn', v)} /></Field>
            <Field label="Cooldown after a trigger (seconds)"><input className="input num" type="number" min={0} value={d.cooldownSec} onChange={e => set('cooldownSec', Number(e.target.value))} /></Field>
            <Field label="Maximum triggers"><input className="input num" type="number" min={1} value={d.maxTriggers} onChange={e => set('maxTriggers', Number(e.target.value))} /></Field>
            <Field label="Confirm over N new candles (debounce)"><input className="input num" type="number" min={1} max={10} value={d.consecutive} onChange={e => set('consecutive', Number(e.target.value))} /></Field>
            <Field label="Re-arm (level triggers)"><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.rearm} onChange={e => set('rearm', e.target.checked)} /> Require the condition to reset first</label></Field>
            <Field label="Start (optional)"><input className="input" type="datetime-local" value={d.startAt} onChange={e => set('startAt', e.target.value)} /></Field>
            <Field label="Expires (optional)"><input className="input" type="datetime-local" value={d.expiresAt} onChange={e => set('expiresAt', e.target.value)} /></Field>
          </div>
        )}
        {step === 5 && (
          <div className="space-y-4">
            <div className="grid gap-2 md:grid-cols-4">{Object.entries(MODE_LABEL).map(([m, l]) => {
              const disabled = (m === 'approval' || m === 'simulation') && !!t && !t.canPrepareOrder && !d.custom
              return <button key={m} disabled={disabled} className={`card p-3 text-left disabled:opacity-40 ${d.mode === m ? 'ring-1 ring-amber-helm' : ''}`} onClick={() => set('mode', m)} data-testid={`mode-${m}`}><div className="font-medium">{l}</div><div className="mt-1 text-xs text-graphite-400">{m === 'monitor' ? 'Alerts only. Never prepares orders.' : m === 'advisory' ? 'Explains what it would do. Never prepares orders.' : m === 'approval' ? 'Prepares an order opportunity. You review a fresh preview and confirm.' : 'Paper trades in an isolated HELM simulated ledger. Never touches an exchange.'}</div></button>
            })}</div>
            {canAct && (
              <div className="grid gap-4 md:grid-cols-3">
                <Field label="Action"><select className="input" value={d.actionKind} onChange={e => set('actionKind', e.target.value)} data-testid="action-kind"><option value="entry">Open / add (entry)</option><option value="protect">Protective stop</option><option value="reduce">Reduce position</option><option value="close">Close position</option></select></Field>
                {d.actionKind === 'entry' && <Field label="Side"><Segmented value={d.side} options={[['BUY', 'Buy / long'], ['SELL', 'Sell / short']]} onChange={v => set('side', v)} testId="side" /></Field>}
                {d.actionKind === 'entry' && <Field label="Size"><div className="flex gap-2"><select className="input w-36" value={d.sizing} onChange={e => set('sizing', e.target.value as Draft['sizing'])}><option value="notional">USD notional</option><option value="percent_capital">% of capital</option></select><input className="input num" value={d.size} onChange={e => set('size', e.target.value)} data-testid="size" /></div></Field>}
                {d.product === 'perp' && d.actionKind === 'entry' && <Field label="Leverage"><input className="input num" type="number" min={1} max={20} value={d.leverage} onChange={e => set('leverage', Number(e.target.value))} /></Field>}
                {(d.actionKind === 'entry' || d.actionKind === 'protect') && <Field label="Stop loss %"><input className="input num" value={d.stopLossPct} onChange={e => set('stopLossPct', e.target.value)} placeholder="e.g. 3" data-testid="stop-pct" /></Field>}
                {d.actionKind === 'entry' && d.mode === 'simulation' && <Field label="Take profit % (simulation)"><input className="input num" value={d.takeProfitPct} onChange={e => set('takeProfitPct', e.target.value)} /></Field>}
                {d.mode === 'simulation' && <Field label="Simulated capital (USD)"><input className="input num" value={d.simCapitalUsd} onChange={e => set('simCapitalUsd', e.target.value)} /></Field>}
              </div>
            )}
          </div>
        )}
        {step === 6 && (
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Max order notional (USD)"><input className="input num" value={d.maxOrderNotionalUsd} onChange={e => set('maxOrderNotionalUsd', e.target.value)} data-testid="max-notional" /></Field>
            <Field label="Max total exposure (USD)"><input className="input num" value={d.maxTotalExposureUsd} onChange={e => set('maxTotalExposureUsd', e.target.value)} /></Field>
            <Field label="Max leverage"><input className="input num" type="number" min={1} max={20} value={d.maxLeverage} onChange={e => set('maxLeverage', Number(e.target.value))} /></Field>
            <Field label="Max proposals per day"><input className="input num" type="number" min={1} max={50} value={d.maxDailyProposals} onChange={e => set('maxDailyProposals', Number(e.target.value))} /></Field>
            <Field label="Max authorised orders per day"><input className="input num" type="number" min={0} max={50} value={d.maxDailyOrders} onChange={e => set('maxDailyOrders', Number(e.target.value))} /></Field>
            <Field label="Proposal expires after (minutes)"><input className="input num" type="number" min={1} value={Math.round(d.proposalTtlSec / 60)} onChange={e => set('proposalTtlSec', Math.max(60, Number(e.target.value) * 60))} /></Field>
            <Field label="Notify via" hint="Telegram needs a verified link (Settings → Notifications). Web Push and email are not available yet.">
              <div className="flex flex-wrap gap-3 text-sm">{[['in_app', 'In-app'], ['g2', 'G2 (while active)'], ['telegram', 'Telegram']].map(([k, l]) => <label key={k} className="flex items-center gap-1.5"><input type="checkbox" checked={d.channels.includes(k!)} onChange={e => set('channels', e.target.checked ? [...d.channels, k!] : d.channels.filter(c => c !== k))} />{l}</label>)}</div>
            </Field>
            <Field label="Minimum severity"><select className="input" value={d.minSeverity} onChange={e => set('minSeverity', e.target.value)}>{['info', 'notice', 'warning', 'critical'].map(s => <option key={s}>{s}</option>)}</select></Field>
          </div>
        )}
        {step === 7 && (
          <div className="space-y-4" data-testid="review">
            <div className="text-sm text-graphite-300">{d.name || '(auto name)'} · {CAT_LABEL[d.category]} · {acct?.alias} <EnvPill env={acct?.environment ?? ''} /> · {MODE_LABEL[d.mode]}</div>
            {check?.summary && <ul className="list-disc space-y-1 pl-5 text-sm" data-testid="policy-summary">{check.summary.map((s, i) => <li key={i}>{s}</li>)}</ul>}
            {check && check.errors.length > 0 && <div className="rounded-lg border border-down/40 bg-down/10 p-3 text-sm text-down" data-testid="policy-errors">{check.errors.map((e, i) => <div key={i}>• {e}</div>)}</div>}
            {check && check.warnings.length > 0 && <div className="rounded-lg border border-amber-helm/40 bg-amber-helm/5 p-3 text-sm text-amber-helm">{check.warnings.map((e, i) => <div key={i}>• {e}</div>)}</div>}
            {!created ? (
              <div className="flex gap-2"><Btn busy={busy} onClick={validate}>Re-check</Btn><Btn variant="amber" busy={busy} disabled={!check?.ok} onClick={save} testId="save-draft">{editId ? 'Save new version' : 'Save draft'}</Btn></div>
            ) : (
              <div className="space-y-3 rounded-lg border border-graphite-700 p-3">
                <div className="text-sm">Saved as version {created.version}. Activating starts 24/7 monitoring on the HELM worker — it keeps running if you close this page.</div>
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={approve} onChange={e => setApprove(e.target.checked)} data-testid="approve-check" /> I reviewed this summary. I understand the agent can only prepare opportunities; every order needs my explicit confirmation on a fresh preview.</label>
                <div className="flex gap-2"><Btn variant="amber" busy={busy} disabled={!approve} onClick={activate} testId="activate">Approve & activate</Btn><Btn href={`/agents/${created.id}`}>Keep as draft</Btn></div>
              </div>
            )}
          </div>
        )}
        {err && <div className="mt-3 text-sm text-down" data-testid="wizard-error">{err}</div>}
      </Card>
      {!created && <div className="flex justify-between"><Btn disabled={step === 0} onClick={() => setStep(s => Math.max(0, s - 1))}>Back</Btn>{step < 7 && <Btn variant="amber" onClick={() => setStep(s => s + 1)} disabled={step === 1 && !d.accountId} testId="wizard-next">Next</Btn>}</div>}
    </div>
  )
}
