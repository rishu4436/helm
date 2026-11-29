'use client'
import { useEffect, useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { ist } from '@/lib/format'
import { Btn, Card, Field, PageHeader } from '../../../ui'

interface Prefs { preferences: { enabled: boolean; minSeverity: string; quietStart: number | null; quietEnd: number | null; cooldownSec: number }; channels: Array<{ id: string; kind: string; label: string | null; verified: boolean; createdAt: string }>; supported: Record<string, boolean | string> }
interface Deliveries { deliveries: Array<{ id: string; channel: string; status: string; title: string; attempts: number; error: string | null; createdAt: string }> }

export default function NotificationSettings() {
  const d = useApi<Prefs>('/v1/notifications/preferences')
  const del = useApi<Deliveries>('/v1/notifications/deliveries')
  const [p, setP] = useState<Prefs['preferences'] | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [link, setLink] = useState<{ deepLink?: string | null; code?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (d.data) setP(d.data.preferences) }, [d.data])
  const save = async () => { if (!p) return; setBusy(true); try { await api('/v1/notifications/preferences', { method: 'PUT', body: p }); setMsg('Saved') } catch (e) { setMsg(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) } }
  const tg = async () => { setBusy(true); try { setLink(await api('/v1/notifications/channels/telegram/link', { method: 'POST' })) } catch (e) { setMsg(e instanceof ApiError ? e.message : 'Failed') } finally { setBusy(false) } }
  return (
    <div className="space-y-6">
      <PageHeader kicker="SETTINGS" title="Agent notifications" subtitle="Opening a notification never authorises a trade. Quiet hours and cooldowns apply to every channel except critical safety alerts in-app." />
      {p && (
        <Card title="Preferences" testId="notif-prefs">
          <div className="grid gap-4 md:grid-cols-4">
            <Field label="Enabled"><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={p.enabled} onChange={e => setP({ ...p, enabled: e.target.checked })} /> Agent notifications on</label></Field>
            <Field label="Minimum severity"><select className="input" value={p.minSeverity} onChange={e => setP({ ...p, minSeverity: e.target.value })}>{['info', 'notice', 'warning', 'critical'].map(s => <option key={s}>{s}</option>)}</select></Field>
            <Field label="Quiet hours (UTC, start–end)"><div className="flex gap-2"><input className="input num" type="number" min={0} max={23} placeholder="22" value={p.quietStart ?? ''} onChange={e => setP({ ...p, quietStart: e.target.value === '' ? null : Number(e.target.value) })} /><input className="input num" type="number" min={0} max={23} placeholder="7" value={p.quietEnd ?? ''} onChange={e => setP({ ...p, quietEnd: e.target.value === '' ? null : Number(e.target.value) })} /></div></Field>
            <Field label="Cooldown per agent (s)"><input className="input num" type="number" min={0} value={p.cooldownSec} onChange={e => setP({ ...p, cooldownSec: Number(e.target.value) })} /></Field>
          </div>
          <div className="mt-4 flex items-center gap-3"><Btn variant="amber" busy={busy} onClick={save} testId="notif-save">Save</Btn>{msg && <span className="text-sm text-graphite-300">{msg}</span>}</div>
        </Card>
      )}
      {d.data && (
        <Card title="Channels">
          <ul className="space-y-2 text-sm">
            {Object.entries(d.data.supported).map(([k, v]) => <li key={k}><b>{k}</b>: {v === true ? <span className="text-up">available</span> : v === false ? <span className="text-graphite-500">not supported yet</span> : <span className="text-amber-helm">{v}</span>}</li>)}
          </ul>
          {d.data.channels.map(c => <div key={c.id} className="mt-2 flex items-center gap-3 text-sm">{c.kind} · {c.label ?? ''} · {c.verified ? 'verified' : 'pending'}<Btn variant="quiet" onClick={async () => { await api(`/v1/notifications/channels/${c.id}`, { method: 'DELETE' }); d.reload() }}>Remove</Btn></div>)}
          {d.data.supported.telegram === true && <div className="mt-3"><Btn busy={busy} onClick={tg}>Link Telegram</Btn>{link && <p className="mt-2 text-sm">Open <a className="text-amber-helm underline" href={link.deepLink ?? "#"} target="_blank" rel="noreferrer">{link.deepLink}</a> and press Start (code {link.code}). The link is verified when the bot receives it.</p>}</div>}
        </Card>
      )}
      <Card title="Delivery log" pad={false}>
        <table className="w-full text-sm"><tbody>{del.data?.deliveries.map(x => <tr key={x.id} className="border-t border-graphite-850"><td className="px-3 py-1.5 text-xs">{ist(x.createdAt)}</td><td>{x.channel}</td><td>{x.status}</td><td>{x.title}</td><td className="text-xs text-graphite-500">{x.attempts} attempt(s){x.error ? ` · ${x.error}` : ''}</td></tr>)}</tbody></table>
      </Card>
    </div>
  )
}
