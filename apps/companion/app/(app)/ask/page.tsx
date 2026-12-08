'use client'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { recordPcm16 } from '@/lib/audio'
import { Btn, Card, PageHeader } from '../../ui'
import { PreviewPanel } from '../../trade-flow'
import { MarketBriefCard, MarketResearchCard } from './market-card'

type CardT = { kind: 'preview' | 'agent_draft' | 'agent_control' | 'agent_paused' | 'clarify' | 'info' | 'market' | 'market_brief' | 'price_alert'; data: Record<string, any> }
interface Msg { id?: string; role: 'user' | 'assistant'; content: string; cards?: CardT[] | null; engine?: string; provider?: string | null; model?: string | null; fallback?: string | null }
interface Turn { conversationId: string; text: string; cards: CardT[]; engine: string; provider: string | null; model: string | null; fallback: string | null; transcript?: string; needsTyping?: boolean; message?: string }

const EXAMPLES = ["Show me Bitcoin's seven-day chart", 'Analyse ASTER', 'Compare Ethereum with Solana', 'Show trending coins', "What's my portfolio worth?", 'Alert me when ETH drops below 2500']

export default function AskHelm() {
  const convs = useApi<{ conversations: Array<{ id: string; title: string; channel: string; updatedAt: string; messages: number }> }>('/v1/ai/conversations')
  const cfgs = useApi<{ configs: Array<{ label: string; model: string; isDefault: boolean; enabled: boolean; status: string }> }>('/v1/ai/configs')
  const [cid, setCid] = useState<string | null>(null)
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [rec, setRec] = useState<{ stop: boolean } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }) }, [msgs])
  const ai = cfgs.data?.configs.find(c => c.isDefault && c.enabled)

  const open = async (id: string) => { setCid(id); const r = await api<{ messages: Msg[] }>(`/v1/ai/conversations/${id}`); setMsgs(r.messages) }
  const push = (r: Turn) => { setCid(r.conversationId); setMsgs(m => [...m, { role: 'assistant', content: r.text, cards: r.cards, engine: r.engine, provider: r.provider, model: r.model, fallback: r.fallback }]); convs.reload() }
  const send = async (m = text) => {
    if (!m.trim() || busy || rec) return
    setBusy(true); setErr(null); setText(''); setMsgs(x => [...x, { role: 'user', content: m }])
    try { push(await api<Turn>('/v1/ai/chat', { method: 'POST', body: { message: m, conversationId: cid, channel: 'web' } })) }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) }
  }
  const voice = async () => {
    if (rec) { rec.stop = true; return }
    if (busy) return
    const sig = { stop: false }; setRec(sig); setErr(null)
    try {
      const a = await recordPcm16(12_000, undefined, sig)
      setRec(null); setBusy(true)
      const r = await api<Turn>('/v1/ai/voice', { method: 'POST', body: { audioBase64: a.base64, sampleRate: 16000, conversationId: cid, channel: 'voice' } })
      if (r.needsTyping) { setErr(r.message ?? 'Type your request instead.'); return }
      setMsgs(x => [...x, { role: 'user', content: `🎙 ${r.transcript}` }]); push(r)
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Microphone unavailable — type instead.') } finally { setRec(null); setBusy(false) }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Ask HELM" subtitle={<>Research crypto, check your portfolio or prepare an action for review. Market research works without an exchange account. {ai ? <span className="text-up">{ai.label} · {ai.model}</span> : <Link className="underline" href="/settings/ai">Connect an AI provider</Link>}</>} />
      <div className="grid gap-4 lg:grid-cols-[220px_1fr]">
        <Card title="Conversations" action={<Btn variant="quiet" onClick={() => { setCid(null); setMsgs([]) }} testId="ask-new">New</Btn>}>
          <ul className="space-y-1 text-sm">{convs.data?.conversations.map(c => <li key={c.id}><button type="button" className={`w-full truncate rounded px-2 py-1 text-left ${c.id === cid ? 'bg-graphite-800' : 'hover:bg-graphite-900'}`} onClick={() => open(c.id)}>{c.channel === 'g2' ? '◐ ' : ''}{c.title}</button></li>)}</ul>
        </Card>
        <Card testId="ask-chat">
          <div className="flex min-h-[420px] flex-col">
            <div className="flex-1 space-y-3 overflow-y-auto">
              {!msgs.length && <div className="space-y-2"><div className="text-sm text-graphite-400">Try:</div><div className="flex flex-wrap gap-2">{EXAMPLES.map(e => <button key={e} type="button" className="pill border border-graphite-700 hover:border-amber-helm" onClick={() => send(e)}>{e}</button>)}</div></div>}
              {msgs.map((m, i) => (
                <div key={i} className={m.role === 'user' ? 'ml-auto max-w-[80%] rounded-lg bg-graphite-800 px-3 py-2 text-sm' : 'max-w-[92%] space-y-2'} data-testid={m.role === 'user' ? 'ask-user' : 'ask-reply'}>
                  {m.role === 'user' ? m.content : (
                    <>
                      <div className="whitespace-pre-wrap text-sm">{m.content}</div>
                      <div className="text-[11px] text-graphite-500" data-testid="ask-engine">{m.engine === 'llm' ? `${m.provider} · ${m.model}` : m.engine === 'safety' ? 'safety rule' : 'structured parser (no AI)'}{m.fallback && m.fallback !== 'no_ai_configured' ? ` · fallback: ${m.fallback}` : ''}</div>
                      {m.cards?.map((c, j) => <CardView key={j} c={c} choose={i === msgs.length - 1 && !busy ? send : undefined} onSaved={t => setMsgs(x => [...x, { role: 'assistant', content: t, engine: 'deterministic' }])} />)}
                    </>
                  )}
                </div>
              ))}
              {busy && <div className="text-sm text-graphite-400">Thinking…</div>}
              <div ref={end} />
            </div>
            {err && <div className="mt-2 text-sm text-down" data-testid="ask-error">{err}</div>}
            <form className="mt-3 flex gap-2" onSubmit={e => { e.preventDefault(); send() }}>
              <input className="input flex-1" value={text} onChange={e => setText(e.target.value)} placeholder="Ask or instruct… (HELM never executes without your confirmation)" maxLength={2000} data-testid="ask-input" />
              <Btn onClick={voice} testId="ask-mic">{rec ? 'Stop' : '🎙'}</Btn>
              <Btn type="submit" variant="amber" busy={busy} testId="ask-send">Send</Btn>
            </form>
          </div>
        </Card>
      </div>
    </div>
  )
}

function CardView({ c, onSaved, choose }: { c: CardT; onSaved: (t: string) => void; choose?: (id: string) => void }) {
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [ack, setAck] = useState(false)
  if (c.kind === 'market') return <MarketResearchCard data={c.data} />
  if (c.kind === 'market_brief') return <MarketBriefCard data={c.data} />
  if (c.kind === 'price_alert') {
    const enable = async () => {
      setBusy(true); setErr(null)
      try {
        const { assetId, direction, thresholdUsd } = c.data
        await api('/v1/market/price-alerts', { method: 'POST', body: { assetId, direction, thresholdUsd } })
        setDone(true)
      } catch (error) { setErr(error instanceof ApiError ? error.message : 'Could not enable the alert.') }
      finally { setBusy(false) }
    }
    return <div className="space-y-2 rounded-lg border border-graphite-700 p-3 text-sm">
      <p>Data provided by <a className="underline" href="https://www.coingecko.com/en/api">CoinGecko</a>. HELM sends one in-app notification when the threshold is met.</p>
      {done ? <Link href="/markets" className="underline">Manage enabled alert</Link> : <Btn onClick={enable} busy={busy}>Enable price alert</Btn>}
      {err && <p role="alert" className="text-down">{err}</p>}
    </div>
  }
  if (c.kind === 'preview') {
    if (done) return <div className="text-xs text-graphite-400">Preview closed.</div>
    return <div className="rounded-lg border border-amber-helm/30 p-2" data-testid="ask-preview"><div className="mb-1 text-xs text-amber-helm">Prepared by Ask HELM — review it. Nothing is sent until you confirm.</div><PreviewPanel preview={c.data.preview} onDiscard={() => setDone(true)} testId="ask-preview-panel" /></div>
  }
  if (c.kind === 'agent_draft') {
    const d = c.data
    const save = async (activate: boolean) => {
      setBusy(true); setErr(null)
      try {
        const r = await api<{ agent: { id: string } }>('/v1/agents', { method: 'POST', body: { name: d.name, policy: d.policy } })
        if (activate) await api(`/v1/agents/${r.agent.id}/activate`, { method: 'POST', body: { approve: true, version: 1 } })
        setDone(true); onSaved(activate ? `“${d.name}” approved and running. Open Agent Studio to watch it.` : `Saved “${d.name}” as a draft in Agent Studio.`)
      } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) }
    }
    return (
      <div className="rounded-lg border border-graphite-700 p-3 text-sm" data-testid="ask-agent-draft">
        <div className="flex items-center gap-2"><b>{d.name}</b><span className="pill border border-graphite-700">{d.policy?.category}</span><span className="pill border border-graphite-700">{d.policy?.mode}</span><span className="text-xs text-graphite-400">{d.account?.alias}</span></div>
        <div className="mt-1 text-graphite-300">{d.summary}</div>
        {(d.errors ?? []).map((e: string) => <div key={e} className="text-xs text-down">• {e}</div>)}
        {(d.warnings ?? []).map((e: string) => <div key={e} className="text-xs text-amber-helm">• {e}</div>)}
        <div className="mt-1 text-xs text-graphite-500">{d.note}</div>
        {!done && <div className="mt-2 flex gap-2">
          <Btn variant="amber" busy={busy} disabled={!d.ok} onClick={() => save(true)} testId="ask-agent-approve">Approve &amp; activate</Btn>
          <Btn busy={busy} onClick={() => save(false)} testId="ask-agent-save">Save as draft</Btn>
          <Btn variant="quiet" onClick={() => setDone(true)}>Discard</Btn>
        </div>}
        {err && <div className="text-xs text-down">{err}</div>}
      </div>
    )
  }
  if (c.kind === 'clarify') return <div className="space-y-2 rounded-lg border border-graphite-700 p-2 text-sm"><p>{c.data.question}</p><div className="flex flex-wrap gap-1">{(c.data.options ?? []).map((o: { id: string; alias: string }) => c.data.market && choose ? <button key={o.id} type="button" className="pill border border-graphite-700 hover:border-amber-helm" onClick={() => choose(o.id)}>{o.alias}</button> : <span key={o.id} className="pill border border-graphite-700">{o.alias}</span>)}</div></div>
  if (c.kind === 'agent_control') {
    // The assistant only PROPOSES. This button is the user's explicit confirmation; it calls the normal agent route.
    const d = c.data
    const verb = d.action === 'resume' ? 'Resume' : d.action === 'edit' ? 'Edit' : 'Pause'
    const run = async () => {
      setBusy(true); setErr(null)
      try {
        if (d.all) { const r = await api<{ paused: number }>('/v1/agents/pause-all', { method: 'POST', body: {} }); onSaved(`Paused ${r.paused} agent(s). Existing exchange orders and stops were not changed.`) }
        else { await api(`/v1/agents/${d.id}/${d.action === 'resume' ? 'resume' : 'pause'}`, { method: 'POST', body: {} }); onSaved(`${verb}d “${d.name}”.${d.action === 'pause' ? ' Existing exchange orders and stops were not changed.' : ''}`) }
        setDone(true)
      } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) }
    }
    return (
      <div className="rounded-lg border border-amber-helm/40 p-3 text-sm" data-testid="ask-agent-control">
        <div><b>{verb} {d.all ? `all active agents (${d.count})` : `“${d.name}”`}?</b> <span className="text-xs text-graphite-400">Proposed by the assistant — nothing has changed yet.</span></div>
        {d.warning && <div className="mt-1 text-xs text-amber-helm" data-testid="ask-agent-control-warning">⚠ {d.warning}</div>}
        {!done && d.action === 'edit' && <Link className="btn mt-2 inline-block" href={`/agents/${d.id}`}>Open agent to edit</Link>}
        {!done && d.action !== 'edit' && <div className="mt-2 space-y-2">
          {d.guardian && d.action === 'pause' && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} data-testid="ask-agent-control-ack" /> I understand portfolio-protection monitoring will stop.</label>}
          <div className="flex gap-2">
            <Btn variant="amber" busy={busy} disabled={d.guardian && d.action === 'pause' && !ack} onClick={run} testId="ask-agent-control-confirm">Confirm {verb.toLowerCase()}</Btn>
            <Btn variant="quiet" onClick={() => setDone(true)}>Cancel</Btn>
          </div>
        </div>}
        {err && <div className="text-xs text-down">{err}</div>}
      </div>
    )
  }
  if (c.kind === 'agent_paused') return <div className="rounded-lg border border-graphite-700 p-2 text-xs text-graphite-300">{c.data.note}</div>
  if (c.kind === 'info' && c.data.title === 'Portfolio') return <div className="rounded-lg border border-graphite-700 p-2 text-xs"><b>Net ${c.data.netLiquidationUsd}</b> · uPnL ${c.data.unrealizedPnlUsd} · {(c.data.accounts ?? []).map((a: { alias: string; valueUsd: string }) => `${a.alias} $${a.valueUsd}`).join(' · ')}</div>
  return <pre className="max-h-40 overflow-auto rounded bg-graphite-950 p-2 text-[11px]">{JSON.stringify(c.data, null, 1)}</pre>
}


