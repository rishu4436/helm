'use client'
import { useParams, useRouter } from 'next/navigation'
import { useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { ago, ist, usd } from '@/lib/format'
import { Btn, Card, ErrorNote, PageHeader, Skeleton } from '../../../ui'
import { type AgentCardT, CAT_LABEL, MODE_LABEL, type Proposal, ProposalReview, RunPill, StatusPill, TraceView } from '../parts'

interface Detail {
  agent: AgentCardT & { lastSuccessAt: string | null; activatedAt: string | null }
  policy: Record<string, any>
  versions: Array<{ version: number; summary: string[]; warnings: string[]; createdAt: string; approvedAt: string | null }>
  decisions: Array<{ id: string; kind: string; severity: string; message: string; version: number; at: string }>
  proposals: Proposal[]
  simTrades: Array<{ id: string; side: string; qty: string; price: string; fee: string; pnl: string | null; reason: string; at: string }>
  evaluationsStored: number
}
interface Evals { evaluations: Array<{ id: string; outcome: string; satisfied: boolean | null; barTime: string | null; price: string | null; dataAgeMs: number | null; at: string }>; retention: string }

export default function AgentDetail() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()
  const d = useApi<Detail>(`/v1/agents/${id}`, { poll: 15_000 })
  const ev = useApi<Evals>(`/v1/agents/${id}/evaluations?limit=30`, { poll: 30_000 })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState<Proposal | null>(null)
  const [tab, setTab] = useState<'history' | 'evals' | 'versions' | 'sim'>('history')
  const act = async (path: string, body?: unknown) => {
    setBusy(true); setErr(null)
    try { const r = await api<{ agent?: { id: string } }>(`/v1/agents/${id}/${path}`, { method: 'POST', body }); if (path === 'duplicate' && r.agent) router.push(`/agents/${r.agent.id}`); d.reload() } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) }
  }
  if (!d.data) return <div className="space-y-4"><ErrorNote error={d.error} onRetry={d.reload} />{!d.error && <Skeleton h="h-64" />}</div>
  const { agent: a, policy: p } = d.data
  const latest = d.data.versions[0]
  return (
    <div className="space-y-6">
      <PageHeader kicker={`${CAT_LABEL[a.category]?.toUpperCase()} AGENT · v${a.version}`} title={a.name} subtitle={<span>{a.instrument ?? 'Whole account'} · {a.timeframe} candles · every {p.monitoring.intervalSec}s · {MODE_LABEL[a.mode]}</span>}
        actions={<>
          <StatusPill s={a.status} />{a.status === 'ACTIVE' && <RunPill s={a.runState} />}
          {a.status === 'DRAFT' && <Btn variant="amber" busy={busy} onClick={() => act('activate', { approve: true, version: a.version })} testId="detail-activate">Approve v{a.version} & activate</Btn>}
          {a.status === 'ACTIVE' && <Btn busy={busy} onClick={() => act('pause')} testId="detail-pause">Pause</Btn>}
          {(a.status === 'PAUSED' || a.status === 'ERROR') && (latest?.approvedAt ? <Btn busy={busy} onClick={() => act('resume')} testId="detail-resume">Resume</Btn> : <Btn variant="amber" busy={busy} onClick={() => act('activate', { approve: true, version: a.version })} testId="detail-activate">Approve v{a.version} & activate</Btn>)}
          <Btn href={`/agents/new?edit=${a.id}`}>Edit</Btn>
          <Btn busy={busy} onClick={() => act('duplicate')}>Duplicate</Btn>
          <Btn href={`/agents/backtest?agent=${a.id}`}>Backtest</Btn>
          {!['DISABLED', 'ARCHIVED'].includes(a.status) && <Btn busy={busy} danger onClick={() => act('disable')}>Disable</Btn>}
          {a.status !== 'ARCHIVED' && <Btn busy={busy} danger onClick={() => act('archive')}>Archive</Btn>}
        </>} />
      {err && <div className="text-sm text-down" data-testid="detail-error">{err}</div>}
      {a.lastError && <div className="rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm text-down">{a.lastError}</div>}
      {a.status === 'DRAFT' && <div className="rounded-xl border border-violet-400/40 bg-violet-400/5 px-4 py-3 text-sm text-violet-200">Draft — not monitoring. Approving starts 24/7 evaluation on the HELM worker. Activation never authorises an order.</div>}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Condition" className="lg:col-span-2">
          <div className="num text-sm" data-testid="condition">{a.condition}</div>
          {latest && <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-graphite-300">{latest.summary.map((s, i) => <li key={i}>{s}</li>)}</ul>}
        </Card>
        <Card title="Runtime">
          <div className="space-y-1 text-sm">
            <div>Last evaluation: <b>{a.lastEvaluatedAt ? ago(a.lastEvaluatedAt) : '—'}</b></div>
            <div>Last success: <b>{a.lastSuccessAt ? ago(a.lastSuccessAt) : '—'}</b></div>
            <div>Next check: <b>{a.nextRunAt ? ist(a.nextRunAt) : '—'}</b></div>
            <div>Triggers: <b>{a.triggerCount}/{a.maxTriggers}</b></div>
            <div>Last outcome: <b>{a.lastOutcome ?? '—'}</b></div>
            {a.sim && <div className="mt-2 rounded border border-violet-400/40 p-2 text-xs text-violet-200">SIMULATED ledger · cash {usd(a.sim.cash)} · qty {a.sim.qty} · realised {usd(a.sim.realizedPnl)} · {a.sim.trades} trades</div>}
          </div>
        </Card>
      </div>
      <Card title="Why it did / didn't trigger (latest evaluation)"><TraceView t={a.lastTrace} /></Card>
      {d.data.proposals.length > 0 && (
        <Card title="Proposals" testId="agent-proposals">
          <div className="space-y-2">{d.data.proposals.map(x => (
            <div key={x.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-graphite-800 p-2 text-sm">
              <span className="pill bg-graphite-700">{x.status}</span><span>{x.kind === 'protect' ? 'Protective stop' : `${x.side} ${x.instrumentId?.split(':')[2] ?? ''}`} · {usd(x.notionalUsd)}</span><span className="text-xs text-graphite-500">{ago(x.createdAt)}</span>
              {x.orderId && <span className="text-xs text-up">order linked</span>}
              {['OPEN', 'REVIEWING', 'BLOCKED'].includes(x.status) && <Btn className="ml-auto" variant="amber" onClick={() => setOpen(x)}>Review</Btn>}
            </div>
          ))}</div>
        </Card>
      )}
      <div className="flex gap-1 text-xs">{(['history', 'evals', 'versions', 'sim'] as const).map(k => <button key={k} className={`btn h-7 py-0 ${tab === k ? 'btn-amber' : 'btn-quiet'}`} aria-pressed={tab === k} onClick={() => setTab(k)}>{k === 'history' ? 'Decision history' : k === 'evals' ? `Evaluations (${d.data!.evaluationsStored})` : k === 'versions' ? 'Versions' : 'Simulated trades'}</button>)}</div>
      {tab === 'history' && <Card testId="decisions"><ul className="space-y-1.5 text-sm">{d.data.decisions.map(x => <li key={x.id} className="flex gap-3"><span className="w-36 shrink-0 text-xs text-graphite-500">{ist(x.at)}</span><span className={`w-36 shrink-0 text-xs ${x.severity === 'warning' || x.severity === 'critical' ? 'text-amber-helm' : 'text-graphite-400'}`}>{x.kind}</span><span>{x.message} <span className="text-xs text-graphite-600">v{x.version}</span></span></li>)}</ul></Card>}
      {tab === 'evals' && <Card><p className="mb-2 text-xs text-graphite-500">{ev.data?.retention}</p><table className="w-full text-sm"><thead className="text-left text-xs text-graphite-500"><tr><th>At</th><th>Outcome</th><th>Met</th><th>Candle</th><th>Price</th><th>Data age</th></tr></thead><tbody>{ev.data?.evaluations.map(e => <tr key={e.id} className="border-t border-graphite-850"><td>{ago(e.at)}</td><td>{e.outcome}</td><td>{e.satisfied === null ? '?' : e.satisfied ? 'yes' : 'no'}</td><td>{e.barTime ? ist(e.barTime) : '—'}</td><td className="num">{e.price ? usd(e.price) : '—'}</td><td>{e.dataAgeMs !== null ? `${Math.round(e.dataAgeMs / 1000)}s` : '—'}</td></tr>)}</tbody></table></Card>}
      {tab === 'versions' && <Card><div className="space-y-3">{d.data.versions.map(v => <div key={v.version} className="rounded-lg border border-graphite-800 p-3 text-sm"><div className="font-medium">Version {v.version} · {ist(v.createdAt)} · {v.approvedAt ? `approved ${ist(v.approvedAt)}` : 'not approved'}</div><ul className="mt-1 list-disc pl-5 text-xs text-graphite-400">{v.summary.map((s, i) => <li key={i}>{s}</li>)}</ul></div>)}</div></Card>}
      {tab === 'sim' && <Card><p className="mb-2 text-xs text-violet-200">SIMULATED — HELM ledger, not exchange fills.</p>{d.data.simTrades.length === 0 ? <p className="text-sm text-graphite-500">No simulated trades.</p> : <table className="w-full text-sm"><tbody>{d.data.simTrades.map(t => <tr key={t.id} className="border-t border-graphite-850"><td>{ist(t.at)}</td><td>{t.side}</td><td className="num">{Number(t.qty).toFixed(6)}</td><td className="num">{usd(t.price)}</td><td className="num">{t.pnl ? usd(t.pnl) : ''}</td><td className="text-xs">{t.reason}</td></tr>)}</tbody></table>}</Card>}
      {open && <ProposalReview p={open} onClose={() => { setOpen(null); d.reload() }} />}
    </div>
  )
}
