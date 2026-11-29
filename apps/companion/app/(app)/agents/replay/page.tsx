'use client'
import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { usd } from '@/lib/format'
import { Btn, Card, Field, PageHeader, Segmented, Stat } from '../../../ui'
import { EquityChart, type Template } from '../parts'

interface Frame { i: number; t: number; close: number; satisfied: boolean | null; outcome: string }
interface Ev { i: number; t: number; kind: 'TRIGGERED' | 'PROPOSAL'; price: number; reason: string; explanation: string[] }
interface Replay { label: string; symbol: string; warmupBars: number; frames: Frame[]; events: Ev[]; triggers: number }
interface Hist { at: string; text: string; tone?: string }
interface Position { side: 'LONG' | 'SHORT'; qty: number; entry: number; stop: number | null; entryBar: number; exit?: number; exitBar?: number; exitReason?: string }

const SUPPORTED = ['price_breakout', 'price_breakdown', 'rsi_threshold', 'ema_crossover', 'pct_move', 'bollinger_breakout', 'volume_spike']
const clock = (t: number) => new Date(t).toISOString().slice(11, 16) + ' (replay clock)'

/** Try HELM Basic — deterministic, clearly labelled replay. No exchange, no AI key, no real or demo order. */
export default function ReplayPage() {
  const tpl = useApi<{ templates: Template[] }>('/v1/agents/templates')
  const usable = (tpl.data?.templates ?? []).filter(t => SUPPORTED.includes(t.id))
  const [templateId, setTemplate] = useState('price_breakout')
  const [params, setParams] = useState<Record<string, number>>({ level: 61000 })
  const [mode, setMode] = useState<'monitor' | 'approval'>('approval')
  const [side, setSide] = useState<'LONG' | 'SHORT'>('LONG')
  const [notional, setNotional] = useState(500)
  const [stopPct, setStopPct] = useState(1.5)
  const [rep, setRep] = useState<Replay | null>(null)
  const [cursor, setCursor] = useState(0)
  const [speed, setSpeed] = useState(8)
  const [playing, setPlaying] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [hist, setHist] = useState<Hist[]>([])
  const [review, setReview] = useState<Ev | null>(null)
  const [pos, setPos] = useState<Position | null>(null)
  const seen = useRef(new Set<number>())
  const t = usable.find(x => x.id === templateId)

  async function start() {
    setErr(null); setRep(null); setHist([]); setPos(null); setReview(null); seen.current = new Set(); setCursor(0)
    try {
      const { strategy } = await api<{ strategy: Record<string, unknown> }>('/v1/agents/strategy-from-template', { method: 'POST', body: { templateId, params: { ...params, timeframe: '1m' } } })
      const r = await api<Replay>('/v1/agents/replay', { method: 'POST', body: { strategy, mode, monitoring: { triggerOn: 'edge', cooldownSec: 0 } } })
      setRep(r); setCursor(r.warmupBars); setPlaying(true)
      setHist([{ at: clock(r.frames[r.warmupBars]!.t), text: `Agent activated on replay (${t?.name ?? templateId}, ${mode === 'approval' ? 'approval required' : 'monitor only'}). Warm-up ${r.warmupBars} bars.` }])
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Replay failed') }
  }

  useEffect(() => {
    if (!playing || !rep || review) return
    const id = setInterval(() => setCursor(c => { if (c >= rep.frames.length - 1) { setPlaying(false); return c } return Math.min(rep.frames.length - 1, c + speed) }), 120)
    return () => clearInterval(id)
  }, [playing, rep, speed, review])

  // Surface events and manage the simulated position as the replay clock advances.
  useEffect(() => {
    if (!rep) return
    for (const e of rep.events) {
      const key = e.i * 10 + (e.kind === 'PROPOSAL' ? 1 : 0)
      if (e.i <= cursor && !seen.current.has(key)) {
        seen.current.add(key)
        setHist(h => [...h, { at: clock(e.t), text: e.kind === 'TRIGGERED' ? `Condition met at ${usd(e.price)} — ${e.explanation[0] ?? e.reason}` : `Proposal prepared at ${usd(e.price)} (awaiting your review).`, tone: e.kind === 'PROPOSAL' ? 'text-amber-300' : 'text-up' }])
        if (e.kind === 'PROPOSAL' && !pos) { setReview(e); setPlaying(false) }
      }
    }
    if (pos && pos.exit == null) {
      for (let i = pos.entryBar + 1; i <= cursor; i++) {
        const f = rep.frames[i]!
        const hit = pos.stop != null && (pos.side === 'LONG' ? f.close <= pos.stop : f.close >= pos.stop)
        if (hit || i === rep.frames.length - 1) { closePos(i, f.close, hit ? 'protective stop' : 'replay ended'); break }
      }
    }
    if (cursor >= rep.frames.length - 1 && rep.frames.length) setHist(h => h.some(x => x.text.startsWith('Replay finished')) ? h : [...h, { at: clock(rep.frames[rep.frames.length - 1]!.t), text: `Replay finished · ${rep.triggers} trigger(s).` }])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, rep])

  function closePos(i: number, px: number, why: string) {
    if (!pos || pos.exit != null || !rep) return
    const pnl = (pos.side === 'LONG' ? px - pos.entry : pos.entry - px) * pos.qty
    setHist(h => [...h, { at: clock(rep.frames[i]!.t), text: `Replay position closed at ${usd(px)} (${why}). Simulated PnL ${usd(pnl)}.`, tone: pnl >= 0 ? 'text-up' : 'text-down' }])
    setPos({ ...pos, exit: px, exitBar: i, exitReason: why })
  }
  function execute() {
    if (!review) return
    const qty = Math.round((notional / review.price) * 1e5) / 1e5
    const stop = stopPct > 0 ? Math.round(review.price * (side === 'LONG' ? 1 - stopPct / 100 : 1 + stopPct / 100) * 100) / 100 : null
    setPos({ side, qty, entry: review.price, stop, entryBar: review.i })
    setHist(h => [...h, { at: clock(review.t), text: `You confirmed. Filled ${side} ${qty} BTC at ${usd(review.price)} in the isolated replay sandbox${stop ? `, protective stop ${usd(stop)}` : ''}.`, tone: 'text-amber-300' }])
    setReview(null); setPlaying(true)
  }
  function reject() { if (!review) return; setHist(h => [...h, { at: clock(review.t), text: 'You rejected the proposal. Nothing executed.' }]); setReview(null); setPlaying(true) }

  const f = rep?.frames[cursor]
  const mark = pos && f ? (pos.exit ?? f.close) : null
  const upnl = pos && mark != null ? (pos.side === 'LONG' ? mark - pos.entry : pos.entry - mark) * pos.qty : null
  return (
    <div className="space-y-6">
      <PageHeader kicker="TRY HELM BASIC" title="Agent replay demo" subtitle="Create a sample monitoring agent and watch the real HELM evaluator run on a deterministic, synthetic BTC/USDT price replay. No exchange credentials, no AI key, no real or demo order — execution happens only in this isolated replay sandbox, and only after you confirm." />
      <div className="rounded-xl border border-violet-400/40 bg-violet-400/5 px-4 py-3 text-sm text-violet-200" data-testid="replay-label">REPLAY · deterministic synthetic prices, identical on every run · not live market data · replayed movements did not happen in real time</div>
      <Card title="1 · Configure a sample agent">
        <div className="grid gap-4 md:grid-cols-4">
          <Field label="Strategy"><select className="input" value={templateId} data-testid="replay-template" onChange={e => { const id = e.target.value; setTemplate(id); setParams(id === 'price_breakout' ? { level: 61000 } : id === 'rsi_threshold' ? { level: 30 } : {}) }}>{usable.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
          {t?.params.filter(p => p.type === 'number').map(p => <Field key={p.key} label={p.label}><input className="input num" type="number" step="any" value={params[p.key] ?? Number(p.default)} onChange={e => setParams({ ...params, [p.key]: Number(e.target.value) })} /></Field>)}
          <Field label="Mode"><Segmented value={mode} options={[['approval', 'Approval required'], ['monitor', 'Monitor only']]} onChange={v => setMode(v)} /></Field>
          {mode === 'approval' && <>
            <Field label="Side"><Segmented value={side} options={[['LONG', 'Long'], ['SHORT', 'Short']]} onChange={v => setSide(v)} /></Field>
            <Field label="Size (USD) / stop %"><div className="flex gap-2"><input className="input num" type="number" value={notional} onChange={e => setNotional(Number(e.target.value))} /><input className="input num w-20" type="number" step="0.1" value={stopPct} onChange={e => setStopPct(Number(e.target.value))} /></div></Field>
          </>}
        </div>
        <div className="mt-4 flex items-center gap-2"><Btn variant="amber" onClick={start} testId="replay-start">Activate on replay</Btn>
          {rep && <><Btn onClick={() => setPlaying(p => !p)} testId="replay-toggle">{playing ? 'Pause' : 'Play'}</Btn><Segmented value={String(speed)} options={[['2', '1×'], ['8', '4×'], ['24', '12×']]} onChange={v => setSpeed(Number(v))} /></>}</div>
        {err && <div className="mt-3 text-sm text-down">{err}</div>}
      </Card>
      {rep && f && <>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="replay-status">
          <Stat label="Monitoring" value={cursor >= rep.frames.length - 1 ? 'FINISHED' : review ? 'AWAITING REVIEW' : playing ? 'MONITORING' : 'PAUSED'} sub={`bar ${cursor + 1}/${rep.frames.length} · ${clock(f.t)}`} />
          <Stat label="Replay price" value={usd(f.close)} sub={rep.symbol} />
          <Stat label="Condition" value={f.satisfied == null ? 'warm-up' : f.satisfied ? 'MET' : 'not met'} tone={f.satisfied ? 'text-up' : undefined} sub={f.outcome} />
          <Stat label="Replay position" value={pos ? `${pos.side} ${pos.qty}` : '—'} sub={upnl != null ? `${pos?.exit != null ? 'realised' : 'unrealised'} ${usd(upnl)}` : 'none'} tone={upnl != null ? (upnl >= 0 ? 'text-up' : 'text-down') : undefined} />
        </div>
        <Card title="2 · Observe monitoring (replay)"><EquityChart points={rep.frames.slice(0, cursor + 1).map(x => [x.t, x.close] as [number, number])} /></Card>
        {review && <Card title="3 · Review the simulated proposal">
          <div className="space-y-2 text-sm" data-testid="replay-proposal">
            <div className="text-xs text-violet-300">REPLAY PROPOSAL · simulated · nothing has executed</div>
            <div>{side} ≈{(notional / review.price).toFixed(5)} BTC (~{usd(notional)}) at {usd(review.price)}{stopPct > 0 ? ` · protective stop ${stopPct}%` : ''}</div>
            <ul className="list-disc pl-5 text-xs text-graphite-400">{(rep.events.find(e => e.i === review.i && e.kind === 'TRIGGERED')?.explanation ?? []).map((x, i) => <li key={i}>{x}</li>)}</ul>
            <div className="flex gap-2 pt-2"><Btn variant="amber" onClick={execute} testId="replay-execute">Confirm · execute in replay sandbox</Btn><Btn onClick={reject} testId="replay-reject">Reject</Btn></div>
          </div>
        </Card>}
        <Card title="4 · Agent history"><ol className="space-y-1 text-sm" data-testid="replay-history">{hist.map((h, i) => <li key={i} className={h.tone}><span className="num text-xs text-graphite-500">{h.at}</span> · {h.text}</li>)}</ol></Card>
      </>}
    </div>
  )
}
