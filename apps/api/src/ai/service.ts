/**
 * HELM Intelligence (BYOK). The user's own provider key is sealed with AES-256-GCM (AAD binds it to user + config)
 * and only unsealed in memory for a single call. The LLM can read scoped data and PREPARE previews / DRAFT agents;
 * it has no tool that executes, activates, withdraws or changes limits. Every execution still needs the normal
 * preview → explicit confirm path. With no AI configured (or on any AI failure) HELM falls back to deterministic parsing.
 */
import type { Prisma, PrismaClient, AiProviderConfig } from '@prisma/client'
import { seal, unseal, type SealedSecret } from '@helm/security'
import { toJsonSafe } from '@helm/portfolio'
import { compass } from '@helm/risk-engine'
import { parseIntent, resolveAccount, HttpWhisperSTT, type SpeechToText } from '@helm/voice-engine'
import type { ProviderId as VenueId, TradeIntent } from '@helm/shared'
import {
  AiError, PROVIDERS, providerInfo, chat, checkEndpoint, redact, runAssistant, llmIntent, coerceIntent, deterministicIntent, safetyRefusal,
  specToPolicy, AgentSpecSchema, type ChatMessage, type ProviderConn, type Card, type ToolOutcome, type HelmIntent, type AgentSpec,
} from '@helm/ai-engine'
import type { AdapterFactory } from '../registry'
import { cachedPortfolio } from '../engine/portfolio'
import { listAccounts, type LoadedAccount } from '../engine/accounts'
import { snapshot, instrumentIdFor } from '../engine/market'
import { previewTrade, previewProtectExisting } from '../engine/trade'
import { resolvable } from '../routes/engine'
import { agentView, checkPolicy, pauseAgent, pauseAll, resumeAgent, httpErr } from '../agents/service'
import { audit } from '../audit'

export interface AiCtx { prisma: PrismaClient; key: Buffer; adapters: AdapterFactory; env?: NodeJS.ProcessEnv; fetch?: typeof fetch }

const aad = (userId: string, id: string) => `ai:${userId}:${id}`
const today = (d = new Date()) => d.toISOString().slice(0, 10)
const hintOf = (k: string) => (k.length <= 8 ? '••••' : `${k.slice(0, 3)}…${k.slice(-4)}`)
/** Self-hosted HELM may call localhost / LAN runtimes (Ollama, LM Studio). Hosted HELM never does. */
export const allowLocal = (env: NodeJS.ProcessEnv = process.env) => env.HELM_AI_ALLOW_LOCAL === '1' || env.HELM_AI_ALLOW_LOCAL === 'true'

export function configView(c: AiProviderConfig, usage?: { requests: number; inputTokens: number; outputTokens: number; failures: number } | null) {
  const info = providerInfo(c.provider)
  return {
    id: c.id, provider: c.provider, providerName: info?.name ?? c.provider, label: c.label, baseUrl: c.baseUrl, model: c.model,
    hasKey: !!c.sealedKey, keyHint: c.keyHint, isDefault: c.isDefault, enabled: c.enabled, sttEnabled: c.sttEnabled, sttAvailable: !!info?.stt,
    status: c.status, lastTestAt: c.lastTestAt, lastError: c.lastError,
    limits: { dailyRequests: c.dailyRequestLimit, dailyTokens: c.dailyTokenLimit, maxTokensPerReply: c.maxTokensPerReply },
    usageToday: usage ?? { requests: 0, inputTokens: 0, outputTokens: 0, failures: 0 }, createdAt: c.createdAt,
  }
}

/** Validates provider + endpoint (SSRF guard) and returns the base URL to store. */
export async function resolveBase(provider: string, baseUrl: string | null | undefined, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const info = providerInfo(provider)
  if (!info) throw httpErr(400, 'AI_PROVIDER', 'Unknown AI provider')
  const raw = info.customUrl ? (baseUrl?.trim() || info.baseUrl) : info.baseUrl
  if (!raw) throw httpErr(400, 'AI_ENDPOINT', 'This provider needs a base URL')
  if (info.local && !allowLocal(env)) throw httpErr(400, 'AI_LOCAL_DISABLED', `${info.name} runs on your own machine. It works with self-hosted HELM (set HELM_AI_ALLOW_LOCAL=1). The hosted HELM server cannot reach your computer.`)
  if (info.customUrl) {
    const chk = await checkEndpoint(raw, { allowLocal: allowLocal(env) })
    if (!chk.ok) throw httpErr(400, 'AI_ENDPOINT_BLOCKED', `Endpoint not allowed: ${chk.reason}`)
    return chk.url!.replace(/\/$/, '')
  }
  return raw
}

export async function connOf(ctx: AiCtx, userId: string, c: AiProviderConfig): Promise<ProviderConn> {
  const info = providerInfo(c.provider)
  if (!info) throw new AiError('MODEL', 'Unknown provider')
  // Re-check custom endpoints on every use (DNS can change after save: rebinding).
  const baseUrl = info.customUrl ? await resolveBase(c.provider, c.baseUrl, ctx.env) : info.baseUrl!
  const apiKey = c.sealedKey ? unseal(ctx.key, c.sealedKey as unknown as SealedSecret, aad(userId, c.id)) : null
  return { provider: c.provider as ProviderConn['provider'], baseUrl, apiKey, fetch: ctx.fetch }
}

export async function createConfig(ctx: AiCtx, userId: string, b: { provider: string; label?: string; baseUrl?: string | null; model: string; apiKey?: string | null; sttEnabled?: boolean; limits?: { dailyRequests?: number; dailyTokens?: number; maxTokensPerReply?: number } }) {
  const info = providerInfo(b.provider)
  if (!info) throw httpErr(400, 'AI_PROVIDER', 'Unknown AI provider')
  if (info.needsKey && !b.apiKey) throw httpErr(400, 'AI_KEY_REQUIRED', `${info.name} needs your own API key`)
  const baseUrl = await resolveBase(b.provider, b.baseUrl, ctx.env)
  const count = await ctx.prisma.aiProviderConfig.count({ where: { userId, revokedAt: null } })
  if (count >= 8) throw httpErr(400, 'AI_LIMIT', 'Up to 8 AI connections per user')
  const c = await ctx.prisma.aiProviderConfig.create({ data: {
    userId, provider: b.provider, label: (b.label?.trim() || info.name).slice(0, 60), baseUrl: info.customUrl ? baseUrl : null, model: b.model.trim().slice(0, 120),
    isDefault: count === 0, sttEnabled: !!b.sttEnabled && !!info.stt,
    dailyRequestLimit: b.limits?.dailyRequests ?? 200, dailyTokenLimit: b.limits?.dailyTokens ?? 200_000, maxTokensPerReply: b.limits?.maxTokensPerReply ?? 600,
  } })
  if (b.apiKey) await ctx.prisma.aiProviderConfig.update({ where: { id: c.id }, data: { sealedKey: seal(ctx.key, b.apiKey.trim(), aad(userId, c.id)) as unknown as Prisma.InputJsonValue, keyHint: hintOf(b.apiKey.trim()) } })
  await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.config.created', subject: c.id, detail: { provider: b.provider, model: c.model } })
  return ctx.prisma.aiProviderConfig.findUniqueOrThrow({ where: { id: c.id } })
}

export async function ownedConfig(prisma: PrismaClient, userId: string, id: string) {
  const c = await prisma.aiProviderConfig.findFirst({ where: { id, userId, revokedAt: null } })
  if (!c) throw httpErr(404, 'NOT_FOUND', 'AI connection not found')
  return c
}

export async function updateConfig(ctx: AiCtx, userId: string, id: string, b: { label?: string; model?: string; baseUrl?: string | null; apiKey?: string | null; enabled?: boolean; isDefault?: boolean; sttEnabled?: boolean; limits?: { dailyRequests?: number; dailyTokens?: number; maxTokensPerReply?: number } }) {
  const c = await ownedConfig(ctx.prisma, userId, id)
  const info = providerInfo(c.provider)!
  const data: Prisma.AiProviderConfigUpdateInput = {}
  if (b.label !== undefined) data.label = b.label.trim().slice(0, 60) || info.name
  if (b.model !== undefined) data.model = b.model.trim().slice(0, 120)
  if (b.baseUrl !== undefined && info.customUrl) data.baseUrl = await resolveBase(c.provider, b.baseUrl, ctx.env)
  if (b.apiKey) { data.sealedKey = seal(ctx.key, b.apiKey.trim(), aad(userId, c.id)) as unknown as Prisma.InputJsonValue; data.keyHint = hintOf(b.apiKey.trim()); data.status = 'UNTESTED'; data.lastError = null }
  if (b.enabled !== undefined) data.enabled = b.enabled
  if (b.sttEnabled !== undefined) data.sttEnabled = b.sttEnabled && !!info.stt
  if (b.limits?.dailyRequests !== undefined) data.dailyRequestLimit = b.limits.dailyRequests
  if (b.limits?.dailyTokens !== undefined) data.dailyTokenLimit = b.limits.dailyTokens
  if (b.limits?.maxTokensPerReply !== undefined) data.maxTokensPerReply = b.limits.maxTokensPerReply
  if (b.isDefault) await ctx.prisma.aiProviderConfig.updateMany({ where: { userId, NOT: { id } }, data: { isDefault: false } })
  if (b.isDefault !== undefined) data.isDefault = b.isDefault
  const out = await ctx.prisma.aiProviderConfig.update({ where: { id }, data })
  await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.config.updated', subject: id, detail: { fields: Object.keys(b).filter(k => k !== 'apiKey'), keyRotated: !!b.apiKey } })
  return out
}

/** Revoke: the sealed key is wiped (not just hidden). */
export async function revokeConfig(ctx: AiCtx, userId: string, id: string) {
  const c = await ownedConfig(ctx.prisma, userId, id)
  await ctx.prisma.aiProviderConfig.update({ where: { id: c.id }, data: { sealedKey: null as unknown as Prisma.InputJsonValue, keyHint: null, revokedAt: new Date(), enabled: false, isDefault: false } })
  if (c.isDefault) {
    const next = await ctx.prisma.aiProviderConfig.findFirst({ where: { userId, revokedAt: null, enabled: true }, orderBy: { createdAt: 'asc' } })
    if (next) await ctx.prisma.aiProviderConfig.update({ where: { id: next.id }, data: { isDefault: true } })
  }
  await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.config.revoked', subject: id, detail: { provider: c.provider } })
}

const safeMsg = (e: unknown, key?: string | null) => redact(e instanceof Error ? e.message : String(e), [key]).slice(0, 300)

export async function testConfig(ctx: AiCtx, userId: string, id: string) {
  const c = await ownedConfig(ctx.prisma, userId, id)
  const started = Date.now()
  let conn: ProviderConn | null = null
  try {
    conn = await connOf(ctx, userId, c)
    const r = await chat(conn, { model: c.model, maxTokens: 20, temperature: 0, timeoutMs: 45_000, messages: [{ role: 'system', content: 'Reply with the single word OK.' }, { role: 'user', content: 'ping' }] })
    await ctx.prisma.aiProviderConfig.update({ where: { id }, data: { status: 'OK', lastTestAt: new Date(), lastError: null } })
    await bumpUsage(ctx.prisma, userId, c.id, r.usage, false)
    return { ok: true, latencyMs: Date.now() - started, model: r.model, reply: r.text.slice(0, 40) }
  } catch (e) {
    const code = e instanceof AiError ? e.code : (e as { helm?: { code: string } }).helm?.code ?? 'ERROR'
    const message = (e as { helm?: { message: string } }).helm?.message ?? safeMsg(e, conn?.apiKey)
    await ctx.prisma.aiProviderConfig.update({ where: { id }, data: { status: code === 'AUTH' ? 'INVALID_KEY' : 'ERROR', lastTestAt: new Date(), lastError: `${code}: ${message}`.slice(0, 300) } })
    return { ok: false, latencyMs: Date.now() - started, code, message }
  }
}

async function bumpUsage(prisma: PrismaClient, userId: string, configId: string, u: { inputTokens: number; outputTokens: number }, failed: boolean, calls = 1) {
  await prisma.aiUsage.upsert({
    where: { userId_configId_day: { userId, configId, day: today() } },
    create: { userId, configId, day: today(), requests: calls, inputTokens: u.inputTokens, outputTokens: u.outputTokens, failures: failed ? 1 : 0 },
    update: { requests: { increment: calls }, inputTokens: { increment: u.inputTokens }, outputTokens: { increment: u.outputTokens }, failures: { increment: failed ? 1 : 0 } },
  })
}

export async function usageToday(prisma: PrismaClient, userId: string) {
  const rows = await prisma.aiUsage.findMany({ where: { userId, day: today() } })
  return new Map(rows.map(r => [r.configId, r]))
}

/** Candidate connections in fallback order: default first, then other enabled ones. Over-limit ones are skipped. */
async function candidates(prisma: PrismaClient, userId: string) {
  const cs = await prisma.aiProviderConfig.findMany({ where: { userId, revokedAt: null, enabled: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })
  const usage = await usageToday(prisma, userId)
  const ok: AiProviderConfig[] = [], limited: string[] = []
  for (const c of cs) {
    const u = usage.get(c.id)
    if (u && (u.requests >= c.dailyRequestLimit || u.inputTokens + u.outputTokens >= c.dailyTokenLimit)) limited.push(c.label)
    else ok.push(c)
  }
  return { ok, limited, any: cs.length > 0 }
}

// ---------------- Tools (scoped to the signed-in user; read + prepare only) ----------------

function pickAccount(accts: LoadedAccount[], hint?: string | null, product?: 'spot' | 'perp') {
  const usable = accts.filter(a => a.canTrade || a.account.environment === 'simulated')
  const h = hint?.toLowerCase().trim()
  if (h) {
    const m = usable.filter(a => a.account.alias.toLowerCase().includes(h) || a.account.provider.toLowerCase().includes(h))
    if (m.length === 1) return { account: m[0]! }
    if (m.length > 1) return { options: m }
  }
  const fit = product === 'perp' ? usable.filter(a => a.account.accountType.includes('futures') || a.account.accountType.includes('unified') || a.account.accountType.includes('perp')) : usable
  const pool = fit.length ? fit : usable
  if (pool.length === 1) return { account: pool[0]! }
  if (!pool.length) return { none: true as const }
  return { options: pool }
}

const accountOpts = (o: LoadedAccount[]) => o.slice(0, 6).map(a => ({ id: a.account.id, alias: a.account.alias, provider: a.account.provider, environment: a.account.environment }))

export function makeTools(ctx: AiCtx, userId: string, channel: string) {
  const ectx = { prisma: ctx.prisma, key: ctx.key, adapters: ctx.adapters }
  const findAgent = async (name: string) => {
    const all = await ctx.prisma.agent.findMany({ where: { userId, status: { not: 'ARCHIVED' } } })
    const n = name.toLowerCase().trim()
    return all.find(a => a.id === name) ?? all.find(a => a.name.toLowerCase() === n) ?? all.find(a => a.name.toLowerCase().includes(n)) ?? null
  }
  const tools: Record<string, (args: Record<string, unknown>) => Promise<ToolOutcome>> = {
    async get_portfolio() {
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const r = { netLiquidationUsd: portfolio.netLiquidationUsd.toFixed(2), unrealizedPnlUsd: portfolio.unrealizedPnlUsd.toFixed(2), grossDerivativeExposureUsd: portfolio.grossDerivativeExposureUsd.toFixed(2), accounts: portfolio.accounts.map(a => ({ alias: a.alias, provider: a.provider, environment: a.environment, valueUsd: a.valueUsd.toFixed(2), positions: a.positions })), topExposures: portfolio.exposures.slice(0, 5).map(e => ({ asset: e.asset, netUsd: e.netDirectionalUsd.toFixed(2) })), asOf: portfolio.asOf }
      return { result: r, card: { kind: 'info', data: { title: 'Portfolio', ...r } } }
    },
    async get_positions(a) {
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const c = compass(portfolio)
      const alias = new Map(portfolio.accounts.map(x => [x.accountId, x.alias]))
      const hint = typeof a.account === 'string' ? a.account.toLowerCase() : null
      const rows = portfolio.positions.filter(p => !p.quantity.isZero()).filter(p => !hint || (alias.get(p.accountId) ?? '').toLowerCase().includes(hint)).slice(0, 20).map(p => ({
        account: alias.get(p.accountId), instrument: p.instrumentId, side: p.side, quantity: p.quantity.abs().toFixed(), entry: p.entryPrice?.toFixed() ?? null, unrealizedPnl: p.unrealizedPnl?.toFixed(2) ?? null,
        protected: !c.unprotected.some(u => u.accountId === p.accountId && u.instrumentId === p.instrumentId),
      }))
      return { result: { positions: rows } }
    },
    async get_price(a) {
      const s = await snapshot(String(a.asset ?? 'BTC'), ctx.fetch)
      return { result: { asset: s.asset, priceUsdt: s.price, change24hPct: s.change24hPct, source: s.source, at: s.at } }
    },
    async get_risk() {
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const c = compass(portfolio)
      return { result: { unprotectedPositions: c.unprotected.map(u => ({ instrument: u.instrumentId, side: u.side, notionalUsd: u.notionalUsd?.toFixed(2) ?? null })), nearLiquidation: c.nearRisk.map(n => ({ instrument: n.instrumentId, distancePct: n.distancePct.toFixed(2) })), largestDirectional: c.largestDirectional ? { asset: c.largestDirectional.asset, netUsd: c.largestDirectional.netUsd.toFixed(2), direction: c.largestDirectional.direction } : null, marginWarnings: c.marginWarnings.map(m => ({ account: m.alias, utilizationPct: m.utilizationPct.toFixed(1) })) } }
    },
    async list_agents() {
      const rows = await ctx.prisma.agent.findMany({ where: { userId, status: { not: 'ARCHIVED' } }, orderBy: { updatedAt: 'desc' }, take: 20 })
      return { result: { agents: rows.map(r => { const v = agentView(r); return { name: v.name, category: v.category, mode: v.mode, status: v.status, runState: v.runState, lastEvaluatedAt: (r as { lastEvaluatedAt?: Date | null }).lastEvaluatedAt ?? null, lastOutcome: (r.state as { lastOutcome?: string } | null)?.lastOutcome ?? null } }) } }
    },
    async explain_agent(a) {
      const ag = await findAgent(String(a.agent ?? ''))
      if (!ag) return { result: { error: 'No agent with that name' } }
      const ev = await ctx.prisma.agentEvaluation.findFirst({ where: { agentId: ag.id }, orderBy: { at: 'desc' } })
      const last = await ctx.prisma.agentDecision.findFirst({ where: { agentId: ag.id }, orderBy: { at: 'desc' } })
      return { result: { agent: ag.name, status: ag.status, latest: ev ? { at: ev.at, outcome: ev.outcome, conditionMet: ev.satisfied, price: ev.price?.toString() ?? null, rules: ev.rules } : null, lastDecision: last ? { at: last.at, kind: last.kind, message: last.message } : null, note: ev ? undefined : 'Not evaluated yet' } }
    },
    async prepare_trade(a) {
      const side = a.side === 'SELL' ? 'SELL' : 'BUY'
      const asset = String(a.asset ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)
      const notional = Number(a.notional_usd)
      if (!asset || !Number.isFinite(notional) || notional <= 0) return { result: { error: 'Need asset and a positive USD amount' }, card: { kind: 'clarify', data: { question: 'Which asset and how many dollars?' } } }
      const product = a.product === 'perp' ? 'perp' : 'spot'
      const accts = await listAccounts(ctx.prisma, ctx.key, ctx.adapters, userId)
      const pick = pickAccount(accts, typeof a.account === 'string' ? a.account : null, product)
      if ('none' in pick) return { result: { error: 'No demo/simulated account that can trade. Connect one or start a simulated account.' } }
      if ('options' in pick) return { result: { needsAccount: true, options: accountOpts(pick.options!) }, card: { kind: 'clarify', data: { question: 'Which account?', options: accountOpts(pick.options!), draft: { side, asset, notional, product } } } }
      const la = pick.account
      const ticket = { accountId: la.account.id, instrumentId: instrumentIdFor(la.account.provider as VenueId, la.account.environment, asset, product), side: side as 'BUY' | 'SELL', notional: String(notional), leverage: a.leverage ? String(a.leverage) : null, stopOffsetPercent: a.stop_pct ? String(a.stop_pct) : null }
      const p = await previewTrade(ectx, userId, ticket)
      await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.preview_prepared', subject: p.proposalId, detail: { channel, instrumentId: ticket.instrumentId, side } })
      const safe = toJsonSafe(p) as Record<string, unknown>
      return { result: { prepared: true, proposalId: p.proposalId, verdict: (p.risk as { verdict: string }).verdict, account: la.account.alias, instrument: ticket.instrumentId, note: 'Prepared only. The user must review and confirm it in HELM.' }, card: { kind: 'preview', data: { preview: safe, ticket, account: { id: la.account.id, alias: la.account.alias, environment: la.account.environment } } } }
    },
    async prepare_protection(a) {
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const c = compass(portfolio)
      const asset = typeof a.asset === 'string' ? a.asset.toUpperCase() : null
      const target = c.unprotected.filter(u => !asset || u.instrumentId.includes(asset))
      if (!target.length) return { result: { message: asset ? `No unprotected ${asset} position` : 'Every open position already has a protective stop.' } }
      if (target.length > 1) return { result: { needsPosition: true, options: target.map(t => t.instrumentId) }, card: { kind: 'clarify', data: { question: 'Which position?', options: target.map(t => ({ id: `${t.accountId}|${t.instrumentId}`, alias: t.instrumentId })) } } }
      const t = target[0]!
      const p = await previewProtectExisting(ectx, userId, { accountId: t.accountId, instrumentId: t.instrumentId, stopOffsetPercent: String(a.stop_pct ?? 3) })
      await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.protection_prepared', subject: p.proposalId, detail: { channel, instrumentId: t.instrumentId } })
      return { result: { prepared: true, proposalId: p.proposalId, instrument: t.instrumentId, note: 'Prepared only; the user confirms.' }, card: { kind: 'preview', data: { preview: toJsonSafe(p), protect: true } } }
    },
    async draft_agent(a) {
      const parsed = AgentSpecSchema.safeParse(a)
      if (!parsed.success) return { result: { error: 'Invalid agent draft', issues: parsed.error.issues.slice(0, 4).map(i => `${i.path.join('.')}: ${i.message}`) } }
      return draftAgentCard(ctx, userId, parsed.data)
    },
    async pause_agent(a) {
      const name = String(a.agent ?? '')
      if (/^all$/i.test(name)) { const r = await pauseAll(ctx, userId); return { result: { paused: r }, card: { kind: 'agent_paused', data: { all: true, result: r, note: 'Monitoring stopped. Existing exchange orders and stops were NOT changed.' } } } }
      const ag = await findAgent(name)
      if (!ag) return { result: { error: 'No agent with that name' } }
      await pauseAgent(ctx, userId, ag.id)
      return { result: { paused: ag.name }, card: { kind: 'agent_paused', data: { id: ag.id, name: ag.name, note: 'Monitoring stopped. Existing exchange orders and stops were NOT changed.' } } }
    },
  }
  return {
    exec: async (name: string, args: Record<string, unknown>) => { const f = tools[name]; if (!f) throw new Error(`Unknown tool ${name}`); return f(args ?? {}) },
    findAgent,
  }
}

/** Agent spec → validated draft policy card. Nothing is created or activated; the user saves/approves it in Agent Studio. */
export async function draftAgentCard(ctx: AiCtx, userId: string, spec: AgentSpec): Promise<ToolOutcome> {
  const accts = await listAccounts(ctx.prisma, ctx.key, ctx.adapters, userId)
  const pick = pickAccount(accts, spec.accountHint, spec.product)
  // Ambiguous → default the draft to a HELM-SIMULATED account (the user can change it before approving).
  const acct = 'account' in pick ? pick.account : 'options' in pick ? (pick.options!.find(a => a.account.environment === 'simulated') ?? pick.options![0]!) : null
  if (!acct) return { result: { error: 'Connect a demo account or start a simulated account first.' } }
  let policy: Record<string, unknown>
  try { policy = specToPolicy(spec, acct.account.id) } catch (e) { return { result: { error: `Unknown template or parameters: ${(e as Error).message.slice(0, 120)}` } } }
  const chk = await checkPolicy(ctx.prisma, userId, policy).catch((e: { helm?: { message: string } }) => ({ error: e.helm?.message ?? 'invalid' }))
  if ('error' in chk) return { result: { error: chk.error } }
  const name = spec.name ?? `${spec.asset ?? 'Portfolio'} ${spec.templateId.replace(/_/g, ' ')}`
  const summaryText = Array.isArray(chk.summary) ? (chk.summary as string[]).join('; ') : String(chk.summary)
  const data = { name, policy: chk.policy, summary: chk.summary, errors: chk.check.errors, warnings: chk.check.warnings, ok: chk.check.ok, account: { id: acct.account.id, alias: acct.account.alias, environment: acct.account.environment }, accountChoices: 'options' in pick ? accountOpts(pick.options!) : undefined, note: 'Draft only — review it, then Save & approve in Agent Studio. HELM agents never execute without your confirmation.' }
  return { result: { drafted: true, name, summary: summaryText, ok: chk.check.ok, errors: chk.check.errors }, card: { kind: 'agent_draft', data: { ...data, summary: summaryText } } }
}

// ---------------- Deterministic path (no LLM) ----------------

async function deterministicTurn(ctx: AiCtx, userId: string, text: string, tools: ReturnType<typeof makeTools>): Promise<{ text: string; cards: Card[]; intent: HelmIntent | null } | null> {
  const run = async (name: string, args: Record<string, unknown>) => tools.exec(name, args)
  let intent = deterministicIntent(text)
  if (!intent) {
    // Reuse the voice grammar for trades ("buy 100 dollars of BTC on binance").
    const { intent: ti } = await parseIntent(text)
    const t = ti as TradeIntent
    if (t.intent === 'PLACE_ORDER' && t.asset && t.side && t.notional) intent = { type: 'PREPARE_TRADE', side: t.side, asset: t.asset, notionalUsd: Number(t.notional), product: t.product === 'perp' ? 'perp' : 'spot', leverage: t.leverage ? Number(t.leverage) : undefined, stopPct: t.stopOffsetPercent ? Number(t.stopOffsetPercent) : undefined, accountHint: t.provider ?? undefined }
    else if (t.intent === 'PREPARE_PROTECTION' && t.stopOffsetPercent) intent = { type: 'PREPARE_PROTECT', asset: t.asset ?? undefined, stopPct: Number(t.stopOffsetPercent) }
    else if (t.intent === 'QUERY_PORTFOLIO' || t.intent === 'QUERY_BALANCE') intent = { type: 'QUERY_PORTFOLIO' }
    else if (t.intent === 'QUERY_POSITIONS') intent = { type: 'QUERY_POSITIONS' }
    else if (t.intent === 'QUERY_UNPROTECTED' || t.intent === 'QUERY_EXPOSURE') intent = { type: 'QUERY_RISK' }
  }
  if (!intent) return null
  return { ...(await handleIntent(ctx, userId, intent, run, tools)), intent }
}

export async function handleIntent(ctx: AiCtx, userId: string, intent: HelmIntent, run: (n: string, a: Record<string, unknown>) => Promise<ToolOutcome>, tools: ReturnType<typeof makeTools>): Promise<{ text: string; cards: Card[] }> {
  const cards: Card[] = []
  const take = (o: ToolOutcome) => { if (o.card) cards.push(o.card); return o.result as Record<string, unknown> }
  switch (intent.type) {
    case 'QUERY_PORTFOLIO': { const r = take(await run('get_portfolio', {})); return { text: `Net value $${r.netLiquidationUsd} across ${(r.accounts as unknown[]).length} account(s); unrealized PnL $${r.unrealizedPnlUsd}.`, cards } }
    case 'QUERY_POSITIONS': { const r = take(await run('get_positions', { account: intent.accountHint })); const ps = r.positions as Array<Record<string, unknown>>; return { text: ps.length ? ps.map(p => `${p.side} ${p.quantity} ${p.instrument} (${p.account})${p.protected ? '' : ' — no stop'}`).join('\n') : 'No open positions.', cards } }
    case 'QUERY_PRICE': { const r = take(await run('get_price', { asset: intent.asset })); return { text: r.priceUsdt ? `${r.asset} is ${r.priceUsdt} USDT (${r.change24hPct ?? '?'}% 24h, ${r.source}).` : `No price available for ${r.asset}.`, cards } }
    case 'QUERY_RISK': { const r = take(await run('get_risk', {})); const u = r.unprotectedPositions as unknown[]; const n = r.nearLiquidation as unknown[]; return { text: `${u.length} unprotected position(s), ${n.length} near liquidation.${r.largestDirectional ? ` Largest exposure: ${(r.largestDirectional as { asset: string; netUsd: string }).asset} $${(r.largestDirectional as { netUsd: string }).netUsd}.` : ''}`, cards } }
    case 'QUERY_AGENTS': { const r = take(await run('list_agents', {})); const a = r.agents as Array<Record<string, unknown>>; return { text: a.length ? a.map(x => `${x.name}: ${x.status}${x.lastOutcome ? ` (${x.lastOutcome})` : ''}`).join('\n') : 'No agents yet. Try “alert me when BTC goes above 100k”.', cards } }
    case 'QUERY_ACTIVITY': { const rows = await ctx.prisma.agentDecision.findMany({ where: { userId }, orderBy: { at: 'desc' }, take: 5 }); return { text: rows.length ? rows.map(r => `• ${r.message}`).join('\n') : 'No recent agent activity.', cards } }
    case 'PREPARE_TRADE': { const r = take(await run('prepare_trade', { side: intent.side, asset: intent.asset, notional_usd: intent.notionalUsd, product: intent.product, leverage: intent.leverage, stop_pct: intent.stopPct, account: intent.accountHint })); if (!intent.notionalUsd) return { text: 'How many dollars?', cards: [{ kind: 'clarify', data: { question: 'How many dollars?' } }] }; return { text: r.prepared ? `Prepared a ${intent.side} ${intent.asset} preview on ${r.account} (risk: ${r.verdict}). Review and confirm it yourself — nothing was sent.` : r.needsAccount ? 'Which account should I use?' : String(r.error ?? 'Could not prepare that.'), cards } }
    case 'PREPARE_PROTECT': { const r = take(await run('prepare_protection', { asset: intent.asset, stop_pct: intent.stopPct })); return { text: r.prepared ? `Prepared a reduce-only stop for ${r.instrument}. Review and confirm it.` : String(r.message ?? r.error ?? 'Which position?'), cards } }
    case 'CREATE_AGENT': { const r = take(await draftAgentCard(ctx, userId, intent.spec)); return { text: r.drafted ? `Drafted “${r.name}”: ${String(r.summary).replace(/\.+$/, "")}. Review it and Save & approve — it will not run until you do.` : String(r.error), cards } }
    case 'PAUSE_AGENT': { const r = take(await run('pause_agent', { agent: intent.agent })); return { text: r.error ? String(r.error) : `Paused ${intent.agent === 'all' ? 'all agents' : r.paused}. Existing exchange orders and stops were not changed.`, cards } }
    case 'RESUME_AGENT': { const ag = await tools.findAgent(intent.agent); if (!ag) return { text: 'No agent with that name.', cards }; await resumeAgent(ctx, userId, ag.id); return { text: `Resumed ${ag.name}.`, cards } }
    case 'EXPLAIN_AGENT': { const r = take(await run('explain_agent', { agent: intent.agent })); if (r.error) return { text: String(r.error), cards }; const l = r.latest as { outcome: string; conditionMet: boolean | null } | null; return { text: l ? `${r.agent}: last evaluation ${l.outcome}${l.conditionMet === false ? ' (condition not met)' : ''}.` : `${r.agent} has not been evaluated yet.`, cards: [...cards, { kind: 'info', data: { title: `Why: ${r.agent}`, latest: r.latest } }] } }
    case 'CLARIFY': return { text: intent.question, cards: [{ kind: 'clarify', data: { question: intent.question, options: intent.options.map(o => ({ id: o, alias: o })) } }] }
    case 'ANSWER': return { text: intent.text, cards }
    case 'UNKNOWN': return { text: `I didn't understand that. ${intent.reason !== 'Not understood' ? intent.reason + '. ' : ''}Try “what's my portfolio”, “buy $50 of BTC”, or “alert me when ETH drops below 2500”.`, cards }
  }
}

const NO_AI_HELP = 'Without an AI provider I understand structured commands: “portfolio”, “positions”, “price of BTC”, “risk”, “buy $50 of BTC”, “alert me when ETH drops below 2500”, “pause all agents”, “why didn’t my BTC agent trigger”. Connect your own AI key in Settings → AI Intelligence for free-form questions.'

// ---------------- Conversation turn ----------------

export interface ChatTurnOut { conversationId: string; text: string; cards: Card[]; engine: 'deterministic' | 'llm' | 'safety'; provider: string | null; model: string | null; fallback: string | null; usage: { inputTokens: number; outputTokens: number; calls: number } | null; toolCalls: Array<{ name: string; ok: boolean; error?: string }> }

export async function chatTurn(ctx: AiCtx, userId: string, b: { message: string; conversationId?: string | null; channel?: 'web' | 'g2' | 'voice'; preferAi?: boolean }): Promise<ChatTurnOut> {
  const channel = b.channel ?? 'web'
  const text = b.message.trim().slice(0, 2000)
  let conv = b.conversationId ? await ctx.prisma.aiConversation.findFirst({ where: { id: b.conversationId, userId } }) : null
  if (b.conversationId && !conv) throw httpErr(404, 'NOT_FOUND', 'Conversation not found')
  if (!conv) conv = await ctx.prisma.aiConversation.create({ data: { userId, channel, title: text.slice(0, 60) || 'Conversation' } })
  const history = await ctx.prisma.aiMessage.findMany({ where: { conversationId: conv.id }, orderBy: { at: 'desc' }, take: 12 })
  await ctx.prisma.aiMessage.create({ data: { conversationId: conv.id, userId, role: 'user', content: text } })
  const tools = makeTools(ctx, userId, channel)
  const done = async (o: Omit<ChatTurnOut, 'conversationId'>, intent?: HelmIntent | null) => {
    await ctx.prisma.aiMessage.create({ data: { conversationId: conv!.id, userId, role: 'assistant', content: o.text.slice(0, 4000), cards: toJsonSafe(o.cards) as Prisma.InputJsonValue, intent: intent ? (intent as unknown as Prisma.InputJsonValue) : undefined, engine: o.engine, provider: o.provider, model: o.model, inputTokens: o.usage?.inputTokens ?? 0, outputTokens: o.usage?.outputTokens ?? 0, fallback: o.fallback } })
    await ctx.prisma.aiConversation.update({ where: { id: conv!.id }, data: { updatedAt: new Date() } })
    return { conversationId: conv!.id, ...o }
  }
  const refusal = safetyRefusal(text)
  if (refusal) return done({ text: refusal, cards: [], engine: 'safety', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })

  // Hybrid: clear structured commands are handled deterministically (fast, free, no key needed).
  const det = await deterministicTurn(ctx, userId, text, tools).catch(e => ({ text: (e as { helm?: { message: string } }).helm?.message ?? (e as Error).message, cards: [] as Card[], intent: null }))
  if (det && !b.preferAi) return done({ text: det.text, cards: det.cards, engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] }, det.intent)

  const { ok, limited, any } = await candidates(ctx.prisma, userId)
  if (!ok.length) {
    const why = !any ? null : limited.length ? `Daily AI limit reached for ${limited.join(', ')}` : 'AI connections are disabled'
    if (det) return done({ text: det.text, cards: det.cards, engine: 'deterministic', provider: null, model: null, fallback: why, usage: null, toolCalls: [] }, det.intent)
    return done({ text: why ? `${why}. ${NO_AI_HELP}` : NO_AI_HELP, cards: [], engine: 'deterministic', provider: null, model: null, fallback: why ?? 'no_ai_configured', usage: null, toolCalls: [] })
  }
  const hist: ChatMessage[] = history.reverse().map(m => ({ role: m.role === 'assistant' ? 'assistant' as const : 'user' as const, content: m.content.slice(0, 1500) }))
  const errors: string[] = []
  for (const c of ok.slice(0, 3)) {
    let conn: ProviderConn | null = null
    try {
      conn = await connOf(ctx, userId, c)
      const info = providerInfo(c.provider)!
      const cc = conn
      const chatFn = (req: Parameters<typeof chat>[1]) => chat(cc, { ...req, timeoutMs: 60_000 })
      if (info.tools) {
        const r = await runAssistant({ chat: chatFn, model: c.model, history: hist, user: text, exec: tools.exec, maxTokens: c.maxTokensPerReply, maxSteps: 4 })
        await bumpUsage(ctx.prisma, userId, c.id, r.usage, false, r.usage.calls)
        return done({ text: r.text, cards: r.cards, engine: 'llm', provider: c.provider, model: c.model, fallback: errors.length ? errors.join('; ') : null, usage: r.usage, toolCalls: r.toolCalls })
      }
      const li = await llmIntent(chatFn, c.model, text)
      await bumpUsage(ctx.prisma, userId, c.id, li.usage, false)
      const intent = coerceIntent(li.raw)
      const h = await handleIntent(ctx, userId, intent, (n, a) => tools.exec(n, a), tools)
      return done({ ...h, engine: 'llm', provider: c.provider, model: c.model, fallback: null, usage: { ...li.usage, calls: 1 }, toolCalls: [] }, intent)
    } catch (e) {
      const code = e instanceof AiError ? e.code : (e as { helm?: { code: string } }).helm?.code ?? 'ERROR'
      errors.push(`${c.label}: ${code}`)
      await bumpUsage(ctx.prisma, userId, c.id, { inputTokens: 0, outputTokens: 0 }, true).catch(() => undefined)
      if (code === 'AUTH') await ctx.prisma.aiProviderConfig.update({ where: { id: c.id }, data: { status: 'INVALID_KEY', lastError: `AUTH: ${safeMsg(e, conn?.apiKey)}` } })
      if (!(e instanceof AiError) && !(e as { helm?: unknown }).helm) throw e
    }
  }
  // Every provider failed → deterministic fallback; never a guessed action.
  const msg = `AI unavailable (${errors.join('; ')}).`
  if (det) return done({ text: `${msg} Used structured parsing instead: ${det.text}`, cards: det.cards, engine: 'deterministic', provider: null, model: null, fallback: msg, usage: null, toolCalls: [] }, det.intent)
  return done({ text: `${msg} ${NO_AI_HELP}`, cards: [], engine: 'deterministic', provider: null, model: null, fallback: msg, usage: null, toolCalls: [] })
}

/** BYO-key speech-to-text: the user's own OpenAI/Groq key (opt-in per connection). */
export async function userStt(ctx: AiCtx, userId: string): Promise<SpeechToText | null> {
  const c = await ctx.prisma.aiProviderConfig.findFirst({ where: { userId, revokedAt: null, enabled: true, sttEnabled: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })
  if (!c) return null
  const info = providerInfo(c.provider)
  if (!info?.stt || !c.sealedKey) return null
  const usage = (await usageToday(ctx.prisma, userId)).get(c.id)
  if (usage && usage.requests >= c.dailyRequestLimit) return null
  const apiKey = unseal(ctx.key, c.sealedKey as unknown as SealedSecret, aad(userId, c.id))
  const inner = new HttpWhisperSTT({ url: info.stt.url, apiKey, model: info.stt.model, fetch: ctx.fetch })
  return {
    id: `byok:${c.provider}:${info.stt.model}`,
    async transcribe(pcm, opts) {
      try { const t = await inner.transcribe(pcm, opts); await bumpUsage(ctx.prisma, userId, c.id, { inputTokens: 0, outputTokens: 0 }, false); return { ...t, provider: `byok:${c.provider}`, label: `${info.name} (your key)` } }
      catch (e) { await bumpUsage(ctx.prisma, userId, c.id, { inputTokens: 0, outputTokens: 0 }, true); throw new Error(safeMsg(e, apiKey)) }
    },
  }
}

export const providerCatalog = (env: NodeJS.ProcessEnv = process.env) => PROVIDERS.map(p => ({ id: p.id, name: p.name, protocol: p.protocol, baseUrl: p.baseUrl, needsKey: p.needsKey, customUrl: p.customUrl, local: p.local, available: !p.local || allowLocal(env), suggestedModels: p.suggestedModels, tools: p.tools, stt: !!p.stt, keyHint: p.keyHint, docs: p.docs }))

