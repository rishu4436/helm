'use client'
import Link from 'next/link'
import { useState } from 'react'
import { api } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { ago, usd } from '@/lib/format'
import { Btn, Card, Empty, ErrorNote, PageHeader, Skeleton, Stat } from '../../ui'
import { AgentCard, type AgentCardT, HealthBadge, type Health, type Proposal, ProposalReview } from './parts'

interface Dash { dashboard: { total: number; active: number; paused: number; expired: number; draft: number; completed: number; error: number; triggered: number; awaitingReview: number; openProposals: number; proposals24h: number; failedEvaluations24h: number; latestEvaluation: string | null; monitoring: string; worker: Health }; agents: AgentCardT[]; recentDecisions: Array<{ agentId: string; agentName: string; kind: string; severity: string; message: string; at: string }> }
interface Notes { notifications: Array<{ id: string; title: string; body: string; severity: string; createdAt: string; readAt: string | null; agentId: string | null }>; unread: number }

export default function AgentsPage() {
  const d = useApi<Dash>('/v1/agents', { poll: 15_000 })
  const props = useApi<{ proposals: Proposal[] }>('/v1/agent-proposals?status=OPEN,REVIEWING,BLOCKED', { poll: 15_000 })
  const notes = useApi<Notes>('/v1/notifications?limit=8', { poll: 30_000 })
  const [open, setOpen] = useState<Proposal | null>(null)
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('all')
  const reload = () => { d.reload(); props.reload(); notes.reload() }
  const db = d.data?.dashboard
  const list = (d.data?.agents ?? []).filter(a => filter === 'all' || a.category === filter || a.status === filter.toUpperCase())
  return (
    <div className="space-y-6">
      <PageHeader kicker="HELM AGENT" title="Agent Studio" subtitle="Persistent agents that keep monitoring after you close this page or take off your glasses. Agents prepare opportunities — they never place an order without your explicit confirmation."
        actions={<>
          <HealthBadge h={db?.worker ?? null} />
          <Btn href="/agents/backtest">Backtest lab</Btn>
          <Btn href="/agents/replay" testId="open-replay">Replay demo</Btn>
          {db && db.active > 0 && <Btn busy={busy} danger onClick={async () => { setBusy(true); try { await api('/v1/agents/pause-all', { method: 'POST' }) } finally { setBusy(false); reload() } }} testId="pause-all">Pause all agents</Btn>}
          <Btn variant="amber" href="/agents/new" testId="new-agent">New agent</Btn>
        </>} />
      <ErrorNote error={d.error} onRetry={d.reload} />
      {!db && !d.error && <Skeleton h="h-32" />}
      {db && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6" data-testid="agent-stats">
          <Stat label="Active" value={db.active} sub={`${db.total} total · ${db.paused} paused`} />
          <Stat label="Awaiting review" value={db.openProposals} tone={db.openProposals ? 'text-amber-helm' : ''} sub={`${db.awaitingReview} agent(s)`} />
          <Stat label="Triggered" value={db.triggered} sub={`${db.proposals24h} proposals / 24h`} />
          <Stat label="Failed checks 24h" value={db.failedEvaluations24h} tone={db.failedEvaluations24h ? 'text-down' : ''} />
          <Stat label="Latest evaluation" value={<span className="text-base">{db.latestEvaluation ? ago(db.latestEvaluation) : '—'}</span>} />
          <Stat label="Monitoring" value={<span className="text-base">{db.monitoring}</span>} tone={db.monitoring === 'HEALTHY' ? 'text-up' : 'text-down'} sub={db.worker.note} />
        </div>
      )}
      {db && db.worker.status !== 'HEALTHY' && <div className="rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-sm text-down" data-testid="worker-offline">{db.worker.note}</div>}

      {(props.data?.proposals.filter(p => p.status !== 'EXPIRED').length ?? 0) > 0 && (
        <Card title="Opportunities awaiting your review" testId="open-proposals">
          <div className="space-y-2">
            {props.data!.proposals.filter(p => p.status !== 'EXPIRED').map(p => (
              <div key={p.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-graphite-800 p-3" data-testid="proposal-row">
                <span className={`pill ${p.status === 'BLOCKED' ? 'bg-down/15 text-down' : 'bg-amber-helm/15 text-amber-helm'}`}>{p.status}</span>
                <span className="font-medium">{p.agentName}</span>
                <span className="text-sm text-graphite-300">{p.kind === 'protect' ? 'Protective stop' : `${p.side} ${p.instrumentId?.split(':')[2] ?? ''}`} · {usd(p.notionalUsd)} · {p.account?.environmentLabel}</span>
                <span className="text-xs text-graphite-500">{ago(p.createdAt)} · expires {ago(p.expiresAt).replace(' ago', '')}</span>
                <Btn className="ml-auto" variant="amber" onClick={() => setOpen(p)} testId="proposal-open">Review</Btn>
              </div>
            ))}
          </div>
        </Card>
      )}

      <div className="flex flex-wrap gap-1 text-xs" role="tablist">
        {['all', 'sentinel', 'strategy', 'guardian', 'portfolio', 'active', 'paused'].map(f => <button key={f} role="tab" aria-pressed={filter === f} className={`btn h-7 py-0 ${filter === f ? 'btn-amber' : 'btn-quiet'}`} onClick={() => setFilter(f)}>{f}</button>)}
      </div>
      {d.data && d.data.agents.length === 0 && <Empty title="No agents yet" hint="Start from a template — e.g. a BTC price alert, an RSI reversal strategy, or a Guardian that watches for positions without a stop." action={<Btn variant="amber" href="/agents/new">Create your first agent</Btn>} />}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" data-testid="agent-list">{list.map(a => <AgentCard key={a.id} a={a} onChanged={reload} />)}</div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Agent activity" testId="agent-activity">
          {(d.data?.recentDecisions ?? []).length === 0 ? <p className="text-sm text-graphite-500">Nothing yet.</p> : (
            <ul className="space-y-2 text-sm">{d.data!.recentDecisions.map((r, i) => <li key={i} className="flex gap-2"><span className="w-16 shrink-0 text-xs text-graphite-500">{ago(r.at)}</span><span><Link href={`/agents/${r.agentId}`} className="font-medium hover:text-amber-helm">{r.agentName}</Link> <span className="text-graphite-500">{r.kind.replace(/_/g, ' ').toLowerCase()}</span> — {r.message}</span></li>)}</ul>
          )}
        </Card>
        <Card title={`Notifications${notes.data?.unread ? ` · ${notes.data.unread} unread` : ''}`} action={<><Btn variant="quiet" href="/settings/notifications">Preferences</Btn>{notes.data?.unread ? <Btn variant="quiet" onClick={async () => { await api('/v1/notifications/read-all', { method: 'POST' }); notes.reload() }}>Mark all read</Btn> : null}</>} testId="notifications">
          {(notes.data?.notifications ?? []).length === 0 ? <p className="text-sm text-graphite-500">No notifications.</p> : (
            <ul className="space-y-2 text-sm">{notes.data!.notifications.map(n => <li key={n.id} className={n.readAt ? 'text-graphite-400' : ''}><span className="text-xs text-graphite-500">{ago(n.createdAt)}</span> <b>{n.title}</b> — {n.body}</li>)}</ul>
          )}
        </Card>
      </div>
      {open && <ProposalReview p={open} onClose={() => { setOpen(null); reload() }} />}
    </div>
  )
}
