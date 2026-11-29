'use client'
import { useMemo, useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { ist } from '@/lib/format'
import { Btn, Card, Field, PageHeader, Pill } from '../../../ui'

interface Prov { id: string; name: string; needsKey: boolean; customUrl: boolean; local: boolean; available: boolean; baseUrl: string | null; suggestedModels: string[]; tools: boolean; stt: boolean; keyHint: string; docs: string }
interface Cfg { id: string; provider: string; providerName: string; label: string; baseUrl: string | null; model: string; hasKey: boolean; keyHint: string | null; isDefault: boolean; enabled: boolean; sttEnabled: boolean; sttAvailable: boolean; status: string; lastTestAt: string | null; lastError: string | null; limits: { dailyRequests: number; dailyTokens: number; maxTokensPerReply: number }; usageToday: { requests: number; inputTokens: number; outputTokens: number; failures: number } ; keyBoundTo?: string | null; portfolioAccess?: boolean; fallbackOrder?: number | null; capabilityLevel?: string; capabilities?: { basic?: boolean; tools?: boolean; json?: boolean } | null }

const STEPS = ['Provider', 'Credentials', 'Model', 'Limits', 'Test & save'] as const

export default function AiSettings() {
  const provs = useApi<{ providers: Prov[]; note: string }>('/v1/ai/providers')
  const cfgs = useApi<{ configs: Cfg[] }>('/v1/ai/configs')
  const fb = useApi<{ fallbackConfigIds: string[] }>('/v1/ai/fallback')
  const [step, setStep] = useState(0)
  const [w, setW] = useState({ provider: '', label: '', baseUrl: '', apiKey: '', model: '', sttEnabled: false, dailyRequests: 200, dailyTokens: 200000, maxTokensPerReply: 600 })
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const [open, setOpen] = useState(false)
  const p = useMemo(() => provs.data?.providers.find(x => x.id === w.provider), [provs.data, w.provider])
  const err = (e: unknown) => setMsg({ tone: 'err', text: e instanceof ApiError ? e.message : 'Failed' })
  const reset = () => { setW({ provider: '', label: '', baseUrl: '', apiKey: '', model: '', sttEnabled: false, dailyRequests: 200, dailyTokens: 200000, maxTokensPerReply: 600 }); setStep(0); setModels([]); setOpen(false) }

  const discover = async () => {
    setBusy(true); setMsg(null)
    try { const r = await api<{ models: string[]; note?: string }>('/v1/ai/models', { method: 'POST', body: { provider: w.provider, baseUrl: w.baseUrl || null, apiKey: w.apiKey || null } }); setModels(r.models); if (!r.models.length) setMsg({ tone: 'err', text: r.note ?? 'No models listed — type the model name.' }) }
    catch (e) { err(e) } finally { setBusy(false) }
  }
  const save = async () => {
    setBusy(true); setMsg(null)
    try {
      const r = await api<{ config: Cfg }>('/v1/ai/configs', { method: 'POST', body: { provider: w.provider, label: w.label || undefined, baseUrl: p?.customUrl ? (w.baseUrl || null) : null, model: w.model, apiKey: w.apiKey || null, sttEnabled: w.sttEnabled, limits: { dailyRequests: w.dailyRequests, dailyTokens: w.dailyTokens, maxTokensPerReply: w.maxTokensPerReply } } })
      setW(x => ({ ...x, apiKey: '' })) // the key leaves browser memory as soon as it is saved
      const t = await api<{ ok: boolean; latencyMs: number; message?: string; code?: string }>(`/v1/ai/configs/${r.config.id}/test`, { method: 'POST' })
      setMsg(t.ok ? { tone: 'ok', text: `Connected — ${r.config.providerName} answered in ${t.latencyMs} ms.` } : { tone: 'err', text: `Saved, but the test failed: ${t.code} ${t.message ?? ''}` })
      cfgs.reload(); reset()
    } catch (e) { err(e) } finally { setBusy(false) }
  }
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setMsg(null); try { await fn() } catch (e) { err(e) } finally { setBusy(false); cfgs.reload(); fb.reload() } }
  const fallbackIds = fb.data?.fallbackConfigIds ?? []
  const setFallback = (ids: string[]) => act(() => api('/v1/ai/fallback', { method: 'PUT', body: { configIds: ids } }))
  const canNext = [!!p && p.available, !p?.needsKey || w.apiKey.length >= 4, !!w.model.trim(), w.dailyRequests > 0, true][step]

  return (
    <div className="space-y-6">
      <PageHeader kicker="SETTINGS" title="AI Intelligence" subtitle="Optional. HELM works fully without AI. Bring your own key from any provider — HELM never pays for, resells or proxies AI usage, and the AI can only read your data and prepare drafts. Every trade still needs your explicit confirmation." />
      <Card title="How your key is handled" testId="ai-security">
        <ul className="list-disc space-y-1 pl-5 text-sm text-graphite-300">
          <li>Encrypted at rest with AES-256-GCM, bound to your account; decrypted only in memory for your own requests.</li>
          <li>Never shown again, never logged, never sent to the browser or glasses. Only a short hint (e.g. sk-…1a2b) is displayed.</li>
          <li>Custom endpoints are checked against private networks and cloud metadata addresses (SSRF protection), on save and on every call.</li>
          <li>The assistant has no tool that places, confirms or activates anything. Daily request/token limits are enforced before each call.</li>
          <li>Each key is bound to the endpoint it was entered for. Changing a connection's URL deletes the stored key — you must re-enter it.</li>
          <li>No automatic fallback: other providers are used only if you opt them in below, and only connections you allow can see portfolio context.</li>
          <li>Delete removes the encrypted key from HELM. If a key may be exposed, also revoke it at your provider.</li>
        </ul>
      </Card>

      <Card title="Your AI connections" action={!open && <Btn variant="amber" onClick={() => setOpen(true)} testId="ai-add">Add connection</Btn>} testId="ai-configs">
        {cfgs.data?.configs.length === 0 && <div className="text-sm text-graphite-400">No AI connected. Ask HELM still understands structured commands like “buy $50 of BTC” or “alert me when ETH drops below 2500”.</div>}
        <div className="space-y-3">
          {cfgs.data?.configs.map(c => (
            <div key={c.id} className="rounded-lg border border-graphite-800 p-3" data-testid="ai-config">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <b>{c.label}</b><span className="text-graphite-400">{c.providerName} · {c.model}</span>
                {c.isDefault && <span className="pill border border-amber-helm/40 text-amber-helm">default</span>}
                <Pill v={c.status === 'OK' ? 'ALLOW' : c.status === 'UNTESTED' ? 'WARN' : 'BLOCK'} title={c.status} /><span className="text-xs text-graphite-400" data-testid="ai-status">{c.status}</span>
                {!c.enabled && <span className="pill border border-graphite-700">disabled</span>}
              </div>
              <div className="mt-1 text-xs text-graphite-400">Key: {c.hasKey ? c.keyHint : 'none (local runtime)'}{c.baseUrl ? ` · ${c.baseUrl}` : ''} · today {c.usageToday.requests}/{c.limits.dailyRequests} requests, {(c.usageToday.inputTokens + c.usageToday.outputTokens).toLocaleString()}/{c.limits.dailyTokens.toLocaleString()} tokens{c.usageToday.failures ? `, ${c.usageToday.failures} failed` : ''}{c.lastTestAt ? ` · tested ${ist(c.lastTestAt)}` : ''}{c.sttEnabled ? ' · speech-to-text on' : ''}</div>
              <div className="mt-1 text-xs" data-testid="ai-capability">Capability: <b className={c.capabilityLevel === 'FULL' ? 'text-up' : 'text-amber-helm'}>{c.capabilityLevel ?? 'UNTESTED'}</b>
                {c.capabilities ? ` · reply ${c.capabilities.basic ? '✓' : '✗'} · tools ${c.capabilities.tools ? '✓' : '✗'} · JSON intents ${c.capabilities.json ? '✓' : '✗'}` : ''}
                {c.capabilityLevel !== 'FULL' && <span className="text-graphite-400"> — answers only; actions use HELM's built-in command parser{c.capabilityLevel === 'UNTESTED' ? ' until you run Test' : ''}.</span>}</div>
              {c.status === 'NEEDS_KEY' && <div className="mt-1 text-xs text-amber-helm" data-testid="ai-needs-key">The endpoint changed, so the old key was deleted. Re-enter the key for {c.baseUrl}.</div>}
              {c.lastError && <div className="mt-1 text-xs text-down">{c.lastError}</div>}
              <div className="mt-2 flex flex-wrap gap-4 text-xs">
                <label className="flex items-center gap-1"><input type="checkbox" checked={!!c.portfolioAccess} onChange={e => act(() => api(`/v1/ai/configs/${c.id}`, { method: 'PUT', body: { portfolioAccess: e.target.checked } }))} data-testid="ai-portfolio" /> Allow portfolio context (balances, positions, orders)</label>
                {!c.isDefault && <label className="flex items-center gap-1"><input type="checkbox" checked={fallbackIds.includes(c.id)} onChange={e => setFallback(e.target.checked ? [...fallbackIds, c.id] : fallbackIds.filter(x => x !== c.id))} data-testid="ai-fallback" /> Use as fallback if my default fails{fallbackIds.includes(c.id) ? ` (#${fallbackIds.indexOf(c.id) + 1})` : ''}</label>}
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Btn busy={busy} onClick={() => act(async () => { const t = await api<{ ok: boolean; latencyMs: number; code?: string; message?: string; capabilityLevel?: string }>(`/v1/ai/configs/${c.id}/test`, { method: 'POST' }); setMsg(t.ok ? { tone: 'ok', text: `OK in ${t.latencyMs} ms · capability ${t.capabilityLevel ?? '—'}` } : { tone: 'err', text: `${t.code}: ${t.message}` }) })} testId="ai-test">Test</Btn>
                {!c.isDefault && <Btn variant="quiet" onClick={() => act(() => api(`/v1/ai/configs/${c.id}`, { method: 'PUT', body: { isDefault: true } }))}>Make default</Btn>}
                <Btn variant="quiet" onClick={() => act(() => api(`/v1/ai/configs/${c.id}`, { method: 'PUT', body: { enabled: !c.enabled } }))}>{c.enabled ? 'Disable' : 'Enable'}</Btn>
                {c.sttAvailable && <Btn variant="quiet" onClick={() => act(() => api(`/v1/ai/configs/${c.id}`, { method: 'PUT', body: { sttEnabled: !c.sttEnabled } }))}>{c.sttEnabled ? 'Speech-to-text off' : 'Use for speech-to-text'}</Btn>}
                <Btn variant="quiet" onClick={() => { const k = prompt(c.status === 'NEEDS_KEY' ? `API key for ${c.baseUrl}` : 'New API key (replaces the stored one)'); if (k) act(() => api(`/v1/ai/configs/${c.id}`, { method: 'PUT', body: { apiKey: k } })) }} testId="ai-rekey">{c.status === 'NEEDS_KEY' ? 'Re-enter key' : 'Rotate key'}</Btn>
                {c.baseUrl && <Btn variant="quiet" onClick={() => { const u = prompt('New endpoint URL. The stored key will be deleted and must be re-entered.', c.baseUrl ?? ''); if (u && u !== c.baseUrl) act(() => api(`/v1/ai/configs/${c.id}`, { method: 'PUT', body: { baseUrl: u } })) }}>Change URL</Btn>}
                <Btn variant="quiet" danger onClick={() => { if (confirm('Delete this connection and its encrypted key from HELM?')) act(() => api(`/v1/ai/configs/${c.id}`, { method: 'DELETE' })) }} testId="ai-delete">Delete</Btn>
              </div>
            </div>
          ))}
        </div>
        {msg && <div className={`mt-3 text-sm ${msg.tone === 'ok' ? 'text-up' : 'text-down'}`} data-testid="ai-msg">{msg.text}</div>}
      </Card>

      {open && (
        <Card title={`Connect a provider · step ${step + 1}/5 · ${STEPS[step]}`} testId="ai-wizard">
          <div className="mb-4 flex gap-1">{STEPS.map((s, i) => <div key={s} className={`h-1 flex-1 rounded ${i <= step ? 'bg-amber-helm' : 'bg-graphite-800'}`} />)}</div>
          {step === 0 && (
            <div className="grid gap-2 md:grid-cols-3">
              {provs.data?.providers.map(x => (
                <button key={x.id} type="button" disabled={!x.available} data-testid={`ai-prov-${x.id}`} onClick={() => setW(v => ({ ...v, provider: x.id, baseUrl: x.customUrl ? (x.baseUrl ?? '') : '', model: x.suggestedModels[0] ?? '', label: '' }))}
                  className={`rounded-lg border p-3 text-left text-sm ${w.provider === x.id ? 'border-amber-helm bg-amber-helm/5' : 'border-graphite-800'} ${x.available ? '' : 'opacity-50'}`}>
                  <div className="font-medium">{x.name}</div>
                  <div className="text-xs text-graphite-400">{x.local ? (x.available ? 'Runs on this HELM server' : 'Self-hosted HELM only') : x.customUrl ? 'Your own endpoint' : 'Your API key'}{x.stt ? ' · speech-to-text' : ''}</div>
                </button>
              ))}
            </div>
          )}
          {step === 1 && p && (
            <div className="grid gap-4 md:grid-cols-2">
              {p.customUrl && <Field label="Base URL" hint={p.local ? 'Local runtimes need self-hosted HELM' : 'HTTPS, public address (private networks are blocked)'}><input className="input" value={w.baseUrl} onChange={e => setW({ ...w, baseUrl: e.target.value })} placeholder={p.baseUrl ?? 'https://…/v1'} data-testid="ai-baseurl" /></Field>}
              <Field label={p.needsKey ? 'API key' : 'API key (optional)'} hint={`Get one at ${p.docs}`}><input className="input" type="password" autoComplete="off" value={w.apiKey} onChange={e => setW({ ...w, apiKey: e.target.value })} placeholder={p.keyHint} data-testid="ai-key" /></Field>
              <Field label="Label"><input className="input" value={w.label} onChange={e => setW({ ...w, label: e.target.value })} placeholder={p.name} /></Field>
            </div>
          )}
          {step === 2 && p && (
            <div className="space-y-3">
              <Field label="Model"><input className="input" value={w.model} onChange={e => setW({ ...w, model: e.target.value })} list="ai-models" data-testid="ai-model" /></Field>
              <datalist id="ai-models">{[...new Set([...p.suggestedModels, ...models])].map(m => <option key={m} value={m} />)}</datalist>
              <div className="flex flex-wrap gap-2">{p.suggestedModels.map(m => <button key={m} type="button" className={`pill border ${w.model === m ? 'border-amber-helm text-amber-helm' : 'border-graphite-700'}`} onClick={() => setW({ ...w, model: m })}>{m}</button>)}</div>
              <Btn busy={busy} onClick={discover} testId="ai-discover">List models from provider</Btn>
              {models.length > 0 && <div className="text-xs text-graphite-400">{models.length} models available</div>}
              {!p.tools && <div className="text-xs text-amber-helm">This provider may not support tool calling; HELM will use structured intents instead.</div>}
            </div>
          )}
          {step === 3 && p && (
            <div className="grid gap-4 md:grid-cols-3">
              <Field label="Daily requests"><input className="input num" type="number" min={1} max={5000} value={w.dailyRequests} onChange={e => setW({ ...w, dailyRequests: Number(e.target.value) })} /></Field>
              <Field label="Daily tokens"><input className="input num" type="number" min={1000} value={w.dailyTokens} onChange={e => setW({ ...w, dailyTokens: Number(e.target.value) })} /></Field>
              <Field label="Max tokens per reply"><input className="input num" type="number" min={64} max={4000} value={w.maxTokensPerReply} onChange={e => setW({ ...w, maxTokensPerReply: Number(e.target.value) })} /></Field>
              {p.stt && <label className="flex items-center gap-2 text-sm md:col-span-3"><input type="checkbox" checked={w.sttEnabled} onChange={e => setW({ ...w, sttEnabled: e.target.checked })} /> Also use this key for speech-to-text (voice commands and Ask HELM by voice)</label>}
              <div className="text-xs text-graphite-400 md:col-span-3">When a limit is reached HELM stops calling the provider for the day and falls back to structured commands. Your provider bills you directly.</div>
            </div>
          )}
          {step === 4 && p && (
            <div className="space-y-2 text-sm">
              <div>Provider: <b>{p.name}</b>{w.baseUrl ? ` · ${w.baseUrl}` : ''}</div>
              <div>Model: <b>{w.model}</b> · Key: {w.apiKey ? `${w.apiKey.slice(0, 3)}…${w.apiKey.slice(-4)}` : 'none'}</div>
              <div>Limits: {w.dailyRequests} requests / {w.dailyTokens.toLocaleString()} tokens per day, {w.maxTokensPerReply} tokens per reply</div>
              <div className="text-xs text-graphite-400">Saving encrypts the key and sends one tiny test request (“ping”) to verify it.</div>
            </div>
          )}
          <div className="mt-5 flex gap-2">
            {step > 0 && <Btn onClick={() => setStep(step - 1)}>Back</Btn>}
            {step < 4 && <Btn variant="amber" disabled={!canNext} onClick={() => setStep(step + 1)} testId="ai-next">Next</Btn>}
            {step === 4 && <Btn variant="amber" busy={busy} onClick={save} testId="ai-save">Save &amp; test</Btn>}
            <Btn variant="quiet" onClick={reset}>Cancel</Btn>
          </div>
        </Card>
      )}
    </div>
  )
}
