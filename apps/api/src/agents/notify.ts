import type { PrismaClient } from '@prisma/client'
import { createHash, randomBytes } from 'node:crypto'
import { SEVERITIES } from '@helm/agent-engine'

export type Severity = (typeof SEVERITIES)[number]
const rank = (s: string) => Math.max(0, SEVERITIES.indexOf(s as Severity))
export const hashCode = (c: string) => createHash('sha256').update(c).digest('hex')

export interface NotifyInput { userId: string; agentId?: string | null; proposalId?: string | null; severity: Severity; title: string; body: string; dedupeKey: string; channels: string[] }

/**
 * Creates one NotificationDelivery per channel (unique on user+channel+dedupeKey → no duplicates even if two workers race).
 * Honors preferences: disabled, min severity, quiet hours (critical still lands in-app), cooldown per agent.
 * Payloads never contain credentials, confirmation tokens or secrets. Opening a notification never authorises a trade.
 */
export async function notify(prisma: PrismaClient, n: NotifyInput): Promise<{ created: number; suppressed: string | null }> {
  const pref = await prisma.notificationPreference.findUnique({ where: { userId: n.userId } })
  let suppressed: string | null = null
  if (pref && !pref.enabled) suppressed = 'notifications disabled'
  else if (rank(n.severity) < rank(pref?.minSeverity ?? 'info')) suppressed = `below minimum severity (${pref?.minSeverity})`
  const h = new Date().getUTCHours()
  const quiet = pref?.quietStart != null && pref?.quietEnd != null && (pref.quietStart <= pref.quietEnd ? h >= pref.quietStart && h < pref.quietEnd : h >= pref.quietStart || h < pref.quietEnd)
  if (!suppressed && n.agentId && pref?.cooldownSec) {
    const recent = await prisma.notificationDelivery.findFirst({ where: { userId: n.userId, agentId: n.agentId, status: { in: ['SENT', 'PENDING', 'READ'] }, createdAt: { gt: new Date(Date.now() - pref.cooldownSec * 1000) }, severity: n.severity } })
    if (recent && rank(n.severity) < rank('warning')) suppressed = `cooldown (${pref.cooldownSec}s)`
  }
  let created = 0
  const channels = [...new Set(['in_app', ...n.channels])] // in-app history is always kept
  for (const ch of channels) {
    const external = ch === 'telegram' || ch === 'webpush' || ch === 'email'
    let status = 'PENDING'
    if (ch === 'in_app' || ch === 'g2') status = suppressed && rank(n.severity) < rank('critical') ? 'SUPPRESSED' : 'SENT'
    if (external) {
      if (suppressed || (quiet && rank(n.severity) < rank('critical'))) status = 'SUPPRESSED'
      else {
        const c = await prisma.notificationChannel.findFirst({ where: { userId: n.userId, kind: ch, verified: true, revokedAt: null } })
        if (!c) status = 'SUPPRESSED'
      }
    }
    try {
      await prisma.notificationDelivery.create({ data: { userId: n.userId, agentId: n.agentId ?? null, proposalId: n.proposalId ?? null, channel: ch, dedupeKey: n.dedupeKey, severity: n.severity, title: n.title.slice(0, 120), body: n.body.slice(0, 1000), status, deliveredAt: status === 'SENT' ? new Date() : null, nextAttemptAt: status === 'PENDING' ? new Date() : null, error: status === 'SUPPRESSED' ? (suppressed ?? (quiet ? 'quiet hours' : 'no verified channel')) : null } })
      created++
    } catch { /* duplicate (same dedupeKey) → already delivered */ }
  }
  return { created, suppressed }
}

// ---------------- Telegram (optional; needs HELM_TELEGRAM_BOT_TOKEN) ----------------
export const telegramConfigured = (env = process.env) => !!env.HELM_TELEGRAM_BOT_TOKEN && !!env.HELM_TELEGRAM_BOT_USERNAME
type Fetch = typeof fetch

/** Starts a secure link: a one-time code (stored hashed, 15 min) that the user must send to the bot from their own Telegram. */
export async function startTelegramLink(prisma: PrismaClient, userId: string) {
  const code = randomBytes(6).toString('hex')
  await prisma.notificationChannel.create({ data: { userId, kind: 'telegram', label: 'Telegram', linkCodeHash: hashCode(code), linkExpiresAt: new Date(Date.now() + 15 * 60_000) } })
  return { code, deepLink: process.env.HELM_TELEGRAM_BOT_USERNAME ? `https://t.me/${process.env.HELM_TELEGRAM_BOT_USERNAME}?start=${code}` : null, expiresInSec: 900 }
}

let tgOffset = 0
/** Polls getUpdates (no public webhook needed) and verifies "/start <code>" messages. The chat id comes from Telegram, never from the user. */
export async function pollTelegramLinks(prisma: PrismaClient, f: Fetch = fetch, env = process.env): Promise<number> {
  if (!telegramConfigured(env)) return 0
  const r = await f(`https://api.telegram.org/bot${env.HELM_TELEGRAM_BOT_TOKEN}/getUpdates?timeout=0&offset=${tgOffset}`).then(x => x.json()).catch(() => null) as { ok?: boolean; result?: Array<{ update_id: number; message?: { text?: string; chat?: { id: number } } }> } | null
  if (!r?.ok || !r.result) return 0
  let linked = 0
  for (const u of r.result) {
    tgOffset = Math.max(tgOffset, u.update_id + 1)
    const m = /^\/start\s+([a-f0-9]{12})$/.exec(u.message?.text?.trim() ?? '')
    if (!m || !u.message?.chat?.id) continue
    const ch = await prisma.notificationChannel.findFirst({ where: { linkCodeHash: hashCode(m[1]!), kind: 'telegram', verified: false, linkExpiresAt: { gt: new Date() }, revokedAt: null } })
    if (!ch) continue
    await prisma.notificationChannel.update({ where: { id: ch.id }, data: { verified: true, target: String(u.message.chat.id), linkCodeHash: null, linkExpiresAt: null } })
    linked++
  }
  return linked
}

/** Delivers PENDING external notifications with retries + exponential backoff (max 5 attempts). */
export async function deliverPending(prisma: PrismaClient, f: Fetch = fetch, env = process.env, max = 25): Promise<{ sent: number; failed: number }> {
  const due = await prisma.notificationDelivery.findMany({ where: { status: 'PENDING', nextAttemptAt: { lte: new Date() } }, orderBy: { createdAt: 'asc' }, take: max })
  let sent = 0, failed = 0
  for (const d of due) {
    const claim = await prisma.notificationDelivery.updateMany({ where: { id: d.id, status: 'PENDING' }, data: { status: 'SENDING', attempts: { increment: 1 } } })
    if (!claim.count) continue
    let ok = false, err = ''
    try {
      if (d.channel === 'telegram') {
        if (!telegramConfigured(env)) err = 'Telegram bot not configured on this server'
        else {
          const ch = await prisma.notificationChannel.findFirst({ where: { userId: d.userId, kind: 'telegram', verified: true, revokedAt: null } })
          if (!ch?.target) err = 'no verified Telegram link'
          else {
            const res = await f(`https://api.telegram.org/bot${env.HELM_TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: ch.target, text: `${d.title}\n${d.body}`, disable_web_page_preview: true }) })
            ok = res.ok; if (!ok) err = `telegram HTTP ${res.status}`
          }
        }
      } else err = `${d.channel} delivery is not supported on this server`
    } catch (e) { err = (e as Error).message.replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, 'bot***') }
    const attempts = d.attempts + 1
    if (ok) { sent++; await prisma.notificationDelivery.update({ where: { id: d.id }, data: { status: 'SENT', deliveredAt: new Date(), error: null } }) }
    else { failed++; const terminal = attempts >= 5 || /not supported|not configured|no verified/.test(err); await prisma.notificationDelivery.update({ where: { id: d.id }, data: { status: terminal ? 'FAILED' : 'PENDING', error: err.slice(0, 200), nextAttemptAt: terminal ? null : new Date(Date.now() + Math.min(3600_000, 5000 * 2 ** attempts)) } }) }
  }
  return { sent, failed }
}
