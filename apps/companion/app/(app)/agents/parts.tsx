'use client'
import Link from 'next/link'
import { useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { ago, usd } from '@/lib/format'
import type { PreviewResp } from '@/lib/types'
import { PreviewPanel } from '../../trade-flow'
import { Btn, Modal, Pill } from '../../ui'

// ---------------- types (mirror of @helm/agent-engine JSON) ----------------
export type Operand = { kind: string; [k: string]: unknown }
export type Rule = { type: 'rule'; left: Operand; op: string; right: Operand; multiplier?: number; label?: string }
export type Group = { type: 'group'; op: 'and' | 'or'; children: Node[] }
export type Node = Rule | Group
export interface Template { id: string; category: string; name: string; description: string; params: Array<{ key: string; label: string; type: string; default: number | string; min?: number; max?: number }>; triggerOn: 'edge' | 'level'; canPrepareOrder: boolean; defaultSide?: 'BUY' | 'SELL'; needsPerp?: boolean; needsPosition?: boolean; calculation: string; limitations: string }
export interface AgentCardT { id: string; name: string; category: string; mode: string; status: string; runState: string; accountId: string; instrument: string | null; strategy: string; timeframe: string; condition: string; version: number; triggerCount: number; maxTriggers: number; lastEvaluatedAt: string | null; nextRunAt: string | null; lastError: string | null; lastOutcome: string | null; lastTrace: Trace | null; awaitingReview?: boolean; recent?: Array<{ kind: string; message: string; at: string }>; sim?: { cash: number; qty: number; realizedPnl: number; trades: number } | null }
export interface Trace { at: string; satisfied: boolean | null; rules: Array<{ label: string; satisfied: boolean | null; reason: string }>; source: string | null; dataAgeMs: number | null; price: number | null }
export interface Proposal { id: string; agentId: string; agentName: string | null; status: string; kind: string; side: string | null; instrumentId: string | null; notionalUsd: string | null; leverage: string | null; stopLossPct: string | null; triggerPrice: string | null; marketDataAt: string | null; expiresAt: string; createdAt: string; risk: { verdict: string; findings: Array<{ verdict: string; message: string }> } | null; agentFindings: Array<{ verdict: string; message: string }>; account: { alias: string; environmentLabel: string } | null; orderId: string | null; result: Record<string, unknown> | null; disclaimer: string }
export interface Health { status: string; healthy: boolean; workers: Array<{ id: string; mode: string; ageSec: number; lastBeatAt: string }>; note: string; killSwitch: { on: boolean; reason?: string } }

export const CAT_LABEL: Record<string, string> = { sentinel: 'Sentinel', strategy: 'Strategy', guardian: 'Guardian', portfolio: 'Portfolio' }
export const MODE_LABEL: Record<string, string> = { monitor: 'Monitor-only', advisory: 'Advisory', approval: 'Approval required', simulation: 'Internal simulation' }
const RUN_TONE: Record<string, string> = { WAITING: 'bg-sky-400/15 text-sky-300', EVALUATING: 'bg-sky-400/15 text-sky-300', TRIGGERED: 'bg-amber-helm/15 text-amber-helm', AWAITING_APPROVAL: 'bg-amber-helm/20 text-amber-helm', BLOCKED_BY_RISK: 'bg-down/15 text-down', STALE_DATA: 'bg-down/15 text-down', IDLE: 'bg-graphite-700 text-graphite-300' }
const STATUS_TONE: Record<string, string> = { ACTIVE: 'bg-up/15 text-up', PAUSED: 'bg-graphite-700 text-graphite-200', DRAFT: 'bg-violet-400/15 text-violet-200', COMPLETED: 'bg-sky-400/15 text-sky-300', EXPIRED: 'bg-graphite-700 text-graphite-400', ERROR: 'bg-down/15 text-down', DISABLED: 'bg-graphite-700 text-graphite-400', ARCHIVED: 'bg-graphite-800 text-graphite-500' }
export const StatusPill = ({ s }: { s: string }) => <span className={`pill ${STATUS_TONE[s] ?? 'bg-graphite-700'}`}>{s}</span>
export const RunPill = ({ s }: { s: string }) => <span className={`pill ${RUN_TONE[s] ?? 'bg-graphite-700'}`}>{s.replace(/_/g, ' ').toLowerCase()}</span>

export function HealthBadge({ h }: { h: Health | null }) {
  if (!h) return null
  const tone = h.status === 'HEALTHY' ? 'border-up/40 text-up' : 'border-down/50 text-down'
  return <span className={`pill border ${tone}`} title={h.note} data-testid="worker-health">{h.status === 'HEALTHY' ? `Monitoring healthy · beat ${h.workers[0]?.ageSec ?? '?'}s ago` : h.status === 'KILL_SWITCH' ? 'Monitoring suspended (kill switch)' : 'Worker offline — agents not evaluating'}</span>
}

export function TraceView({ t }: { t: Trace | null }) {
  if (!t) return <p className="text-sm text-graphite-500">No evaluation yet.</p>
  return (
    <div className="space-y-1.5 text-sm" data-testid="trace">
      <div className="text-xs text-graphite-500">Last evaluation {ago(t.at)} · {t.source ?? 'account data'}{t.dataAgeMs !== null ? ` · data age ${Math.round(t.dataAgeMs / 1000)}s` : ''} · result <b className={t.satisfied ? 'text-up' : 'text-graphite-200'}>{t.satisfied === null ? 'unknown (insufficient data)' : t.satisfied ? 'condition met' : 'not met'}</b></div>
      {t.rules.map((r, i) => (
        <div key={i} className="flex items-start gap-2"><span className={r.satisfied ? 'text-up' : r.satisfied === false ? 'text-down' : 'text-graphite-500'}>{r.satisfied ? '✓' : r.satisfied === false ? '✗' : '?'}</span><div><div>{r.label}</div><div className="num text-xs text-graphite-500">{r.reason}</div></div></div>
      ))}
    </div>
  )
}

export function AgentCard({ a, onChanged }: { a: AgentCardT; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const act = async (path: string) => { setBusy(true); try { await api(`/v1/agents/${a.id}/${path}`, { method: 'POST' }) } finally { setBusy(false); onChanged() } }
  return (
    <div className="card p-4" data-testid="agent-card">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/agents/${a.id}`} className="text-base font-semibold hover:text-amber-helm">{a.name}</Link>
        <span className="pill border border-graphite-700">{CAT_LABEL[a.category]}</span>
        <StatusPill s={a.status} />{a.status === 'ACTIVE' && <RunPill s={a.runState} />}
        {a.awaitingReview && <span className="pill bg-amber-helm/20 text-amber-helm">review needed</span>}
      </div>
      <div className="mt-2 text-sm text-graphite-300">{a.instrument ?? 'Account'} · {a.timeframe} · {MODE_LABEL[a.mode]}</div>
      <div className="num mt-1 truncate text-xs text-graphite-500" title={a.condition}>{a.condition}</div>
      <div className="mt-3 grid grid-cols-3 gap-2 text-xs text-graphite-500">
        <div>Last check<br /><span className="text-graphite-200">{a.lastEvaluatedAt ? ago(a.lastEvaluatedAt) : '—'}</span></div>
        <div>Next<br /><span className="text-graphite-200">{a.nextRunAt ? ago(a.nextRunAt).replace(' ago', '') : '—'}</span></div>
        <div>Triggers<br /><span className="text-graphite-200">{a.triggerCount}/{a.maxTriggers}</span></div>
      </div>
      {a.recent && a.recent[0] && <div className="mt-2 truncate text-xs text-graphite-400" title={a.recent[0].message}>{a.recent[0].kind.replace(/_/g, ' ').toLowerCase()}: {a.recent[0].message}</div>}
      {a.lastError && <div className="mt-2 text-xs text-down">{a.lastError}</div>}
      <div className="mt-3 flex gap-2">
        {a.status === 'ACTIVE' && <Btn busy={busy} onClick={() => act('pause')} testId="agent-pause">Pause</Btn>}
        {(a.status === 'PAUSED' || a.status === 'ERROR') && <Btn busy={busy} onClick={() => act('resume')} testId="agent-resume">Resume</Btn>}
        <Btn href={`/agents/${a.id}`}>Details</Btn>
      </div>
    </div>
  )
}

/** Opportunity → fresh preview (new single-use token) → existing confirm flow. Opening it never authorises anything. */
export function ProposalReview({ p, onClose }: { p: Proposal; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [fresh, setFresh] = useState<{ preview: PreviewResp; freshness: { message: string; materialChange: boolean; driftPct: number | null } } | null>(null)
  const review = async () => { setBusy(true); setErr(null); try { setFresh(await api(`/v1/agent-proposals/${p.id}/review`, { method: 'POST' })) } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) } }
  const dismiss = async () => { setBusy(true); try { await api(`/v1/agent-proposals/${p.id}/dismiss`, { method: 'POST' }); onClose() } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) } }
  return (
    <Modal open title={`Agent proposal · ${p.agentName ?? ''}`} onClose={onClose} wide>
      <div className="space-y-3" data-testid="proposal-review">
        <div className="rounded-lg border border-amber-helm/30 bg-amber-helm/5 px-3 py-2 text-xs text-amber-helm">{p.disclaimer}</div>
        {!fresh && (
          <>
            <div className="grid gap-2 text-sm md:grid-cols-2">
              <div>Action: <b>{p.kind === 'protect' ? 'Protective stop' : `${p.side} ${p.instrumentId?.split(':')[2] ?? ''}`}</b></div>
              <div>Account: <b>{p.account?.alias}</b> <span className="pill border border-graphite-700">{p.account?.environmentLabel}</span></div>
              <div>Size at trigger: <b>{usd(p.notionalUsd)}</b>{p.leverage ? ` · ${p.leverage}×` : ''}{p.stopLossPct ? ` · stop ${p.stopLossPct}%` : ''}</div>
              <div>Trigger price: <b className="num">{usd(p.triggerPrice)}</b> · {ago(p.createdAt)}</div>
              <div>Shield at trigger: <Pill v={p.risk?.verdict ?? 'n/a'} /></div>
              <div>Expires: {new Date(p.expiresAt).toLocaleString()}</div>
            </div>
            {[...(p.agentFindings ?? []), ...(p.risk?.findings ?? [])].filter(f => f.verdict !== 'ALLOW').map((f, i) => <div key={i} className="text-xs text-graphite-300">• {f.verdict}: {f.message}</div>)}
            <div className="flex gap-2">
              {['OPEN', 'REVIEWING'].includes(p.status) && <Btn variant="amber" busy={busy} onClick={review} testId="proposal-fresh-preview">Generate fresh preview</Btn>}
              {['OPEN', 'REVIEWING', 'BLOCKED'].includes(p.status) && <Btn busy={busy} onClick={dismiss} testId="proposal-dismiss">Dismiss</Btn>}
              <Btn variant="quiet" onClick={onClose}>Close</Btn>
            </div>
          </>
        )}
        {fresh && (
          <>
            <div className={`rounded-lg px-3 py-2 text-xs ${fresh.freshness.materialChange ? 'border border-down/40 bg-down/10 text-down' : 'border border-graphite-700 text-graphite-300'}`} data-testid="freshness">{fresh.freshness.message}</div>
            <PreviewPanel preview={fresh.preview as never} onDiscard={onClose} testId="agent-preview" />
          </>
        )}
        {err && <div className="text-sm text-down">{err}</div>}
      </div>
    </Modal>
  )
}

// ---------------- visual no-code rule builder ----------------
const OPERANDS: Array<[string, string]> = [['price', 'Price'], ['const', 'Number'], ['volume', 'Volume'], ['sma', 'SMA'], ['ema', 'EMA'], ['rsi', 'RSI'], ['macd', 'MACD'], ['bollinger', 'Bollinger'], ['atr', 'ATR'], ['highest', 'N-bar high'], ['lowest', 'N-bar low'], ['pct_change', '% change'], ['volatility', 'Volatility %'], ['funding_rate', 'Funding rate %'], ['portfolio', 'Portfolio metric'], ['position', 'Position metric'], ['time', 'Time (UTC)']]
const OPS: Array<[string, string]> = [['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['eq', '='], ['crosses_above', 'crosses above'], ['crosses_below', 'crosses below']]
const defaults: Record<string, Operand> = {
  price: { kind: 'price', field: 'close' }, const: { kind: 'const', value: 0 }, volume: { kind: 'volume' }, sma: { kind: 'sma', period: 20, source: 'close' }, ema: { kind: 'ema', period: 20 }, rsi: { kind: 'rsi', period: 14 },
  macd: { kind: 'macd', line: 'macd', fast: 12, slow: 26, signal: 9 }, bollinger: { kind: 'bollinger', band: 'upper', period: 20, k: 2 }, atr: { kind: 'atr', period: 14 }, highest: { kind: 'highest', period: 20 }, lowest: { kind: 'lowest', period: 20 },
  pct_change: { kind: 'pct_change', period: 4 }, volatility: { kind: 'volatility', period: 20 }, funding_rate: { kind: 'funding_rate' }, portfolio: { kind: 'portfolio', metric: 'unprotected_positions' }, position: { kind: 'position', metric: 'pnl_pct' }, time: { kind: 'time', metric: 'hour_utc' },
}
const ENUMS: Record<string, string[]> = { field: ['close', 'open', 'high', 'low'], source: ['close', 'volume'], line: ['macd', 'signal', 'hist'], band: ['upper', 'mid', 'lower'], metric_portfolio: ['equity_usd', 'gross_exposure_usd', 'max_concentration_pct', 'stable_pct', 'drawdown_pct', 'unprotected_positions', 'max_leverage', 'margin_utilization_pct', 'open_positions'], metric_position: ['quantity', 'notional_usd', 'unrealized_pnl_usd', 'pnl_pct', 'leverage', 'liquidation_distance_pct'], metric_time: ['hour_utc', 'weekday_utc', 'minute_utc'] }

function OperandEdit({ o, onChange, testId }: { o: Operand; onChange: (o: Operand) => void; testId?: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <select className="input h-8 w-auto py-0 text-xs" value={o.kind} onChange={e => onChange({ ...defaults[e.target.value]! })} data-testid={testId}>{OPERANDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      {Object.entries(o).filter(([k]) => k !== 'kind').map(([k, v]) => {
        const enumKey = k === 'metric' ? `metric_${o.kind}` : k
        if (ENUMS[enumKey]) return <select key={k} className="input h-8 w-auto py-0 text-xs" value={String(v)} onChange={e => onChange({ ...o, [k]: e.target.value })}>{ENUMS[enumKey]!.map(x => <option key={x}>{x}</option>)}</select>
        return <input key={k} aria-label={k} title={k} className="input num h-8 w-24 py-0 text-xs" type="number" step="any" value={Number(v)} onChange={e => onChange({ ...o, [k]: Number(e.target.value) })} data-testid={testId ? `${testId}-${k}` : undefined} />
      })}
    </span>
  )
}

export function RuleBuilder({ node, onChange, depth = 0 }: { node: Node; onChange: (n: Node) => void; depth?: number }) {
  if (node.type === 'rule') {
    return (
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-graphite-800 bg-graphite-950 p-2" data-testid="rule-row">
        <OperandEdit o={node.left} onChange={left => onChange({ ...node, left })} testId="rule-left" />
        <select className="input h-8 w-auto py-0 text-xs" value={node.op} onChange={e => onChange({ ...node, op: e.target.value })} data-testid="rule-op">{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        {(node.multiplier ?? 1) !== 1 && <span className="text-xs text-graphite-400">{node.multiplier}×</span>}
        <OperandEdit o={node.right} onChange={right => onChange({ ...node, right })} testId="rule-right" />
        <label className="ml-1 text-[11px] text-graphite-500">×<input className="input num ml-1 h-7 w-14 py-0 text-xs" type="number" step="0.1" min="0.1" value={node.multiplier ?? 1} onChange={e => onChange({ ...node, multiplier: Number(e.target.value) || 1 })} /></label>
      </div>
    )
  }
  const set = (i: number, n: Node | null) => { const c = [...node.children]; if (n) c[i] = n; else c.splice(i, 1); onChange({ ...node, children: c.length ? c : [blankRule()] }) }
  return (
    <div className={`space-y-2 rounded-xl border p-3 ${depth ? 'border-graphite-700' : 'border-graphite-800'}`} data-testid="rule-group">
      <div className="flex items-center gap-2 text-xs">
        <span className="text-graphite-500">{depth ? 'Group:' : 'WHEN'}</span>
        <select className="input h-7 w-auto py-0 text-xs" value={node.op} onChange={e => onChange({ ...node, op: e.target.value as 'and' | 'or' })} data-testid="group-op"><option value="and">ALL of (AND)</option><option value="or">ANY of (OR)</option></select>
      </div>
      {node.children.map((c, i) => (
        <div key={i} className="flex items-start gap-1.5">
          <div className="min-w-0 flex-1"><RuleBuilder node={c} onChange={n => set(i, n)} depth={depth + 1} /></div>
          <button type="button" className="btn btn-quiet h-8 px-2 text-xs" onClick={() => set(i, null)} aria-label="Remove condition">✕</button>
        </div>
      ))}
      <div className="flex gap-2">
        <button type="button" className="btn btn-ghost h-7 py-0 text-xs" onClick={() => onChange({ ...node, children: [...node.children, blankRule()] })} data-testid="add-rule">+ Condition</button>
        {depth < 3 && <button type="button" className="btn btn-ghost h-7 py-0 text-xs" onClick={() => onChange({ ...node, children: [...node.children, { type: 'group', op: 'or', children: [blankRule()] }] })}>+ Group</button>}
      </div>
    </div>
  )
}
export const blankRule = (): Rule => ({ type: 'rule', left: { kind: 'price', field: 'close' }, op: 'crosses_above', right: { kind: 'const', value: 100000 }, multiplier: 1 })

export function EquityChart({ points, h = 140 }: { points: Array<[number, number]>; h?: number }) {
  if (points.length < 2) return null
  const xs = points.map(p => p[0]), ys = points.map(p => p[1])
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
  const W = 600
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${(((p[0] - x0) / (x1 - x0 || 1)) * W).toFixed(1)},${(h - ((p[1] - y0) / (y1 - y0 || 1)) * (h - 8) - 4).toFixed(1)}`).join(' ')
  return <svg viewBox={`0 0 ${W} ${h}`} className="w-full" role="img" aria-label="Equity curve"><path d={d} fill="none" stroke="#f5a623" strokeWidth="1.6" /><text x="4" y="12" fill="#888" fontSize="10">{usd(y1, 0)}</text><text x="4" y={h - 4} fill="#888" fontSize="10">{usd(y0, 0)}</text></svg>
}
