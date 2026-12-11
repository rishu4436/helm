'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { marketCardSchema } from '@helm/shared'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { recordPcm16 } from '@/lib/audio'
import { Btn, Card } from '../../ui'
import { MarketBriefCard, MarketResearchCard } from './market-card'

const PreviewPanel = dynamic(() => import('../../trade-flow').then(module => module.PreviewPanel))

type CardT = { kind: 'preview' | 'agent_draft' | 'agent_control' | 'agent_paused' | 'clarify' | 'info' | 'market' | 'market_brief' | 'price_alert'; data: Record<string, any> }
interface Msg { id?: string; role: 'user' | 'assistant'; content: string; cards?: CardT[] | null; engine?: string; provider?: string | null; model?: string | null; fallback?: string | null }
interface Turn { conversationId: string; text: string; cards: CardT[]; engine: string; provider: string | null; model: string | null; fallback: string | null; transcript?: string; needsTyping?: boolean; message?: string }

const examples = [
  { label: 'Bitcoin chart', question: 'Show me Bitcoin’s seven-day chart' },
  { label: 'ASTER resistance', question: 'Mark resistance for ASTER' },
  { label: 'Trending coins', question: 'Show trending coins' },
]

function keepConversation(id: string | null) {
  const url = new URL(window.location.href)
  if (url.pathname !== '/ask') return
  if (id) url.searchParams.set('conversation', id)
  else url.searchParams.delete('conversation')
  window.history.replaceState(null, '', url)
}

export default function AskHelm() {
  const [historyOpen, setHistoryOpen] = useState(false)
  const convs = useApi<{ conversations: Array<{ id: string; title: string }> }>(historyOpen ? '/v1/ai/conversations' : null)
  const [cid, setCid] = useState<string | null>(null)
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [rec, setRec] = useState<{ stop: boolean } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)
  const lock = useRef(false)
  const recording = useRef<{ stop: boolean } | null>(null)
  useEffect(() => {
    if (msgs.length) end.current?.scrollIntoView({ block: 'nearest' })
  }, [msgs])
  useEffect(() => () => {
    if (recording.current) { recording.current.stop = true; recording.current = null }
  }, [])
  const activeMarket = useMemo(() => {
    const market = msgs.slice().reverse().find(m => m.cards?.some(c => c.kind === 'market' || (c.kind === 'clarify' && c.data.market)))
    return marketCardSchema.safeParse(market?.cards?.find(c => c.kind === 'market')?.data).data
  }, [msgs])

  const open = useCallback(async (id: string, restore = false) => {
    if (lock.current) return
    lock.current = true
    setLoadingHistory(true)
    setErr(null)
    try {
      const r = await api<{ messages: Msg[] }>(`/v1/ai/conversations/${encodeURIComponent(id)}`)
      setCid(id); setMsgs(r.messages); keepConversation(id); setHistoryOpen(false)
    } catch (error) {
      if (restore) keepConversation(null)
      setErr(error instanceof ApiError && error.status !== 404 ? error.message : 'That conversation could not be opened. You can start a new one.')
    } finally {
      lock.current = false
      setLoadingHistory(false)
    }
  }, [])
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('conversation')
    if (id) void open(id, true)
  }, [open])

  const push = (r: Turn) => {
    setCid(r.conversationId)
    keepConversation(r.conversationId)
    setMsgs(m => [...m, { role: 'assistant', content: r.text, cards: r.cards, engine: r.engine, provider: r.provider, model: r.model, fallback: r.fallback }])
    if (historyOpen) void convs.reload()
  }
  const send = async (m = text) => {
    const message = m.trim()
    if (!message || lock.current) return
    lock.current = true
    setBusy(true); setErr(null); setText(''); setMsgs(x => [...x, { role: 'user', content: message }])
    try { push(await api<Turn>('/v1/ai/chat', { method: 'POST', body: { message, conversationId: cid, channel: 'web' } })) }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not send your question. Try again.'); setMsgs(x => x.slice(0, -1)); setText(message) }
    finally { lock.current = false; setBusy(false) }
  }
  const voice = async () => {
    if (recording.current) { recording.current.stop = true; return }
    if (lock.current) return
    lock.current = true
    const sig = { stop: false }; recording.current = sig; setRec(sig); setErr(null)
    try {
      const a = await recordPcm16(12_000, undefined, sig)
      if (recording.current !== sig) return
      recording.current = null; setRec(null); setBusy(true)
      const r = await api<Turn>('/v1/ai/voice', { method: 'POST', body: { audioBase64: a.base64, sampleRate: 16000, conversationId: cid, channel: 'voice' } })
      if (r.needsTyping) { setErr(r.message ?? 'Type your request instead.'); return }
      setMsgs(x => [...x, { role: 'user', content: r.transcript ?? 'Voice question' }]); push(r)
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Microphone unavailable. You can type your question.') }
    finally { lock.current = false; recording.current = null; setRec(null); setBusy(false) }
  }
  const pending = busy || !!rec || loadingHistory

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Ask HELM</h1>
          <p className="mt-1 text-sm text-graphite-300">Ask for a crypto chart, then follow up in your own words.</p>
        </div>
        <div className="flex gap-1">
          <button type="button" className="btn btn-quiet" aria-expanded={historyOpen} aria-controls="ask-history" disabled={pending} onClick={() => setHistoryOpen(open => !open)}>Past chats</button>
          {cid && <Btn variant="quiet" disabled={pending} onClick={() => { setCid(null); setMsgs([]); setText(''); setErr(null); keepConversation(null) }} testId="ask-new">New chat</Btn>}
        </div>
      </header>
      {historyOpen && <section id="ask-history" className="card px-4 py-3" aria-label="Past chats">
        {convs.loading ? <p role="status" className="text-sm text-graphite-300">Loading past chats…</p>
          : convs.error ? <button type="button" className="btn btn-quiet" onClick={() => void convs.reload()}>Retry loading past chats</button>
          : convs.data?.conversations.length ? <ul className="space-y-1 text-sm">
            {convs.data.conversations.map(c => <li key={c.id}><button type="button" disabled={pending} className="w-full rounded-lg px-2 py-2 text-left hover:bg-graphite-850" aria-current={c.id === cid ? 'true' : undefined} onClick={() => void open(c.id)}>{c.title}</button></li>)}
          </ul> : <p className="text-sm text-graphite-300">Your conversations will appear here.</p>}
      </section>}
      <Card testId="ask-chat">
          {msgs.length > 0 && <div className="mb-5 space-y-4">
              {msgs.map((m, i) => (
                <div key={m.id ?? i} className={m.role === 'user' ? 'ml-auto w-fit max-w-[88%] rounded-lg bg-graphite-800 px-3 py-2 text-sm break-words' : 'space-y-2 break-words'} data-testid={m.role === 'user' ? 'ask-user' : 'ask-reply'}>
                  {m.role === 'user' ? m.content : (
                    <>
                      <div className="whitespace-pre-wrap text-sm">{m.content}</div>
                      <details className="text-xs text-graphite-300"><summary className="w-fit cursor-pointer">Response details</summary><p className="mt-1" data-testid="ask-engine">{m.engine === 'llm' ? `${m.provider} · ${m.model}` : m.engine === 'safety' ? 'safety rule' : 'HELM parsed the request'}{m.fallback && m.fallback !== 'no_ai_configured' ? ` · ${m.fallback}` : ''}</p></details>
                      {m.cards?.map((c, j) => <CardView key={j} c={c} choose={i === msgs.length - 1 && !pending ? send : undefined} onSaved={t => setMsgs(x => [...x, { role: 'assistant', content: t, engine: 'deterministic' }])} />)}
                    </>
                  )}
                </div>
              ))}
          </div>}
          {activeMarket && <div className="mb-3 flex flex-wrap items-center gap-2 text-xs" aria-label="Active chart">
            <span className="rounded-md bg-amber-helm/12 px-2 py-1.5 font-medium text-amber-helm">{activeMarket.title} · {activeMarket.view === 'overview' ? 'overview' : `${activeMarket.days} days`}</span>
            {activeMarket.series.length === 1 && <Btn variant="quiet" disabled={pending} onClick={() => send('Mark resistance')}>Mark resistance</Btn>}
            {activeMarket.days !== 30 && <Btn variant="quiet" disabled={pending} onClick={() => send('Make it 30 days')}>View 30 days</Btn>}
          </div>}
          {err && <p className="mb-3 text-sm text-down" role="alert" data-testid="ask-error">{err}</p>}
          {pending && <p className="mb-3 text-sm text-graphite-300" role="status">{rec ? 'Listening… Select Stop to send.' : loadingHistory ? 'Opening conversation…' : 'Finding your answer…'}</p>}
          <form className="grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[1fr_auto_auto]" onSubmit={e => { e.preventDefault(); void send() }}>
            <input className="input col-span-2 min-w-0 sm:col-span-1" aria-label="Your question for HELM" value={text} onChange={e => setText(e.target.value)} placeholder={msgs.length ? 'Ask a follow-up' : 'Try “Show Bitcoin’s seven-day chart”'} maxLength={2000} data-testid="ask-input" />
            <Btn onClick={voice} disabled={busy || loadingHistory} className="justify-center" testId="ask-mic">{rec ? 'Stop' : 'Speak'}</Btn>
            <Btn type="submit" variant="amber" disabled={pending || !text.trim()} className="justify-center" testId="ask-send">Send</Btn>
          </form>
          {!msgs.length && <div className="mt-4 flex flex-wrap items-center gap-2 text-sm text-graphite-300">
            <span>Try asking</span>
            {examples.map(example => <button key={example.label} type="button" disabled={pending} className="rounded-lg border border-graphite-700 px-3 py-2 font-medium text-graphite-100 hover:border-amber-helm disabled:opacity-50" onClick={() => void send(example.question)}>{example.label}</button>)}
          </div>}
          <div ref={end} />
      </Card>
      {!msgs.length && <p className="text-sm text-graphite-300">Have Even G2 glasses? <Link href="/devices" className="underline hover:text-graphite-100">Pair your glasses</Link></p>}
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
  return null
}


