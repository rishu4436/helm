/**
 * HELM Intelligence (BYOK). The user's own provider key is sealed with AES-256-GCM (AAD binds it to user + config)
 * and only unsealed in memory for a single call. The LLM can read scoped data and PREPARE previews / DRAFT agents;
 * it has no tool that executes, activates, withdraws or changes limits. Every execution still needs the normal
 * preview → explicit confirm path. With no AI configured (or on any AI failure) HELM falls back to deterministic parsing.
 */
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Prisma, PrismaClient, AiProviderConfig } from '@prisma/client'
import { seal, unseal, type SealedSecret } from '@helm/security'
import { toJsonSafe } from '@helm/portfolio'
import { compass } from '@helm/risk-engine'
import { parseIntent, resolveAccount, HttpWhisperSTT, type SpeechToText } from '@helm/voice-engine'
import type { ProviderId as VenueId, TradeIntent } from '@helm/shared'
import { sum } from '@helm/shared'
import {
  AiError, PROVIDERS, providerInfo, chat, checkEndpoint, redact, runAssistant, llmIntent, coerceIntent, deterministicIntent, safetyRefusal,
  pinnedFetch, probeCapabilities, TOOL_DEFS, MARKET_ONLY_TOOLS, type ChatRequest, type ChatResult,
  specToPolicy, AgentSpecSchema, type ChatMessage, type ProviderConn, type Card, type ToolOutcome, type HelmIntent, type AgentSpec,
} from '@helm/ai-engine'
import type { AdapterFactory } from '../registry'
import { cachedPortfolio } from '../engine/portfolio'
import { listAccounts, type LoadedAccount } from '../engine/accounts'
import { snapshot, instrumentIdFor } from '../engine/market'
import { previewTrade, previewProtectExisting } from '../engine/trade'
import { resolvable } from '../routes/engine'
import { agentView, checkPolicy, httpErr } from '../agents/service'
import { audit } from '../audit'
import type { CoinGecko } from '../engine/coingecko'
import { deterministicBrief, deterministicResearch, interpretMarketJson, marketChartClarification, marketInterpretationPrompt, marketInterpretationSchema, marketLevelRequest, pendingChartAsset, priorResearch, researchSummary, resolveMarketTimeframe, runBrief, runResearch } from './research'
import { priceAlertPhrase } from '../engine/market-alerts'

export interface AiCtx { prisma: PrismaClient; key: Buffer; adapters: AdapterFactory; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; research?: CoinGecko }

/** AES-GCM AAD: binds a sealed key to the user, the connection and (when known) the exact origin it was authorised for. */
const aad = (userId: string, id: string, origin: string | null = null) => (origin ? `ai:${userId}:${id}:${origin}` : `ai:${userId}:${id}`)
export const originOf = (u: string) => new URL(u).origin
const today = (d = new Date()) => d.toISOString().slice(0, 10)
const hintOf = (k: string) => (k.length <= 8 ? '••••' : `${k.slice(0, 3)}…${k.slice(-4)}`)
/** Self-hosted HELM may call localhost / LAN runtimes (Ollama, LM Studio). Hosted HELM never does. */
export const allowLocal = (env: NodeJS.ProcessEnv = process.env) => env.HELM_AI_ALLOW_LOCAL === '1' || env.HELM_AI_ALLOW_LOCAL === 'true'

export function configView(c: AiProviderConfig, usage?: { requests: number; inputTokens: number; outputTokens: number; failures: number } | null) {
  const info = providerInfo(c.provider)
  return {
    id: c.id, provider: c.provider, providerName: info?.name ?? c.provider, label: c.label, baseUrl: c.baseUrl, model: c.model,
    hasKey: !!c.sealedKey, keyHint: c.keyHint, isDefault: c.isDefault, enabled: c.enabled, sttEnabled: c.sttEnabled, sttAvailable: !!info?.stt,
    status: c.status, lastTestAt: c.lastTestAt, lastError: c.lastError, keyBoundTo: c.keyOrigin,
    portfolioAccess: c.portfolioAccess, fallbackOrder: c.fallbackOrder, capabilityLevel: c.capabilityLevel, capabilities: c.capabilities ?? null,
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

/** Outbound client for AI endpoints: validated + pinned DNS at connect time, no redirects, capped responses. */
export const aiEgress = (ctx: Pick<AiCtx, 'fetch' | 'env'>) => ctx.fetch ?? pinnedFetch({ allowLocal: allowLocal(ctx.env) })

export async function connOf(ctx: AiCtx, userId: string, c: AiProviderConfig): Promise<ProviderConn> {
  const info = providerInfo(c.provider)
  if (!info) throw new AiError('MODEL', 'Unknown provider')
  // Save-time style re-check (fast fail); the real protection is the pinned connection in aiEgress().
  const baseUrl = info.customUrl ? await resolveBase(c.provider, c.baseUrl, ctx.env) : info.baseUrl!
  let apiKey: string | null = null
  if (c.sealedKey) {
    const origin = originOf(baseUrl)
    // A key is only ever sent to the origin it was entered for. Legacy (unbound) keys are accepted only for providers
    // with a fixed, HELM-defined endpoint; custom endpoints need the key re-entered.
    if (c.keyOrigin ? c.keyOrigin !== origin : info.customUrl) throw new AiError('AUTH', 'This key is not authorised for the current endpoint. Re-enter the API key for this connection.')
    apiKey = unseal(ctx.key, c.sealedKey as unknown as SealedSecret, aad(userId, c.id, c.keyOrigin))
  }
  return { provider: c.provider as ProviderConn['provider'], baseUrl, apiKey, fetch: aiEgress(ctx) }
}

export async function createConfig(ctx: AiCtx, userId: string, b: { provider: string; label?: string; baseUrl?: string | null; model: string; apiKey?: string | null; sttEnabled?: boolean; portfolioAccess?: boolean; limits?: { dailyRequests?: number; dailyTokens?: number; maxTokensPerReply?: number } }) {
  const info = providerInfo(b.provider)
  if (!info) throw httpErr(400, 'AI_PROVIDER', 'Unknown AI provider')
  if (info.needsKey && !b.apiKey) throw httpErr(400, 'AI_KEY_REQUIRED', `${info.name} needs your own API key`)
  const baseUrl = await resolveBase(b.provider, b.baseUrl, ctx.env)
  const count = await ctx.prisma.aiProviderConfig.count({ where: { userId, revokedAt: null } })
  if (count >= 8) throw httpErr(400, 'AI_LIMIT', 'Up to 8 AI connections per user')
  const c = await ctx.prisma.aiProviderConfig.create({ data: {
    userId, provider: b.provider, label: (b.label?.trim() || info.name).slice(0, 60), baseUrl: info.customUrl ? baseUrl : null, model: b.model.trim().slice(0, 120),
    isDefault: count === 0, sttEnabled: !!b.sttEnabled && !!info.stt,
    // Only the user's first (default) connection may see portfolio context by default; others must be authorised explicitly.
    portfolioAccess: b.portfolioAccess ?? count === 0,
    dailyRequestLimit: b.limits?.dailyRequests ?? 200, dailyTokenLimit: b.limits?.dailyTokens ?? 200_000, maxTokensPerReply: b.limits?.maxTokensPerReply ?? 600,
  } })
  if (b.apiKey) { const origin = originOf(baseUrl); await ctx.prisma.aiProviderConfig.update({ where: { id: c.id }, data: { sealedKey: seal(ctx.key, b.apiKey.trim(), aad(userId, c.id, origin)) as unknown as Prisma.InputJsonValue, keyHint: hintOf(b.apiKey.trim()), keyOrigin: origin } }) }
  await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.config.created', subject: c.id, detail: { provider: b.provider, model: c.model } })
  return ctx.prisma.aiProviderConfig.findUniqueOrThrow({ where: { id: c.id } })
}

export async function ownedConfig(prisma: PrismaClient, userId: string, id: string) {
  const c = await prisma.aiProviderConfig.findFirst({ where: { id, userId, revokedAt: null } })
  if (!c) throw httpErr(404, 'NOT_FOUND', 'AI connection not found')
  return c
}

export async function updateConfig(ctx: AiCtx, userId: string, id: string, b: { label?: string; model?: string; baseUrl?: string | null; apiKey?: string | null; enabled?: boolean; isDefault?: boolean; sttEnabled?: boolean; portfolioAccess?: boolean; limits?: { dailyRequests?: number; dailyTokens?: number; maxTokensPerReply?: number } }) {
  const c = await ownedConfig(ctx.prisma, userId, id)
  const info = providerInfo(c.provider)!
  const data: Prisma.AiProviderConfigUpdateInput = {}
  if (b.label !== undefined) data.label = b.label.trim().slice(0, 60) || info.name
  if (b.model !== undefined) data.model = b.model.trim().slice(0, 120)
  let base = info.customUrl ? (c.baseUrl ?? info.baseUrl!) : info.baseUrl!
  let destinationChanged = false
  if (b.baseUrl !== undefined && info.customUrl) {
    const next = await resolveBase(c.provider, b.baseUrl, ctx.env)
    destinationChanged = next !== c.baseUrl
    data.baseUrl = next; base = next
  }
  if (b.apiKey) {
    const origin = originOf(base)
    data.sealedKey = seal(ctx.key, b.apiKey.trim(), aad(userId, c.id, origin)) as unknown as Prisma.InputJsonValue; data.keyHint = hintOf(b.apiKey.trim()); data.keyOrigin = origin
    data.status = 'UNTESTED'; data.lastError = null; data.capabilityLevel = 'UNTESTED'; data.capabilities = null as unknown as Prisma.InputJsonValue
  } else if (destinationChanged) {
    // New destination → the old secret is wiped; the user must re-enter a key authorised for the new endpoint.
    data.sealedKey = null as unknown as Prisma.InputJsonValue; data.keyHint = null; data.keyOrigin = null
    data.status = c.sealedKey || info.needsKey ? 'NEEDS_KEY' : 'UNTESTED'; data.lastError = c.sealedKey ? 'Endpoint changed: the stored key was deleted. Re-enter the API key for the new endpoint.' : null
    data.capabilityLevel = 'UNTESTED'; data.capabilities = null as unknown as Prisma.InputJsonValue
  }
  if (b.model !== undefined && b.model.trim() !== c.model) { data.capabilityLevel = 'UNTESTED'; data.capabilities = null as unknown as Prisma.InputJsonValue }
  if (b.portfolioAccess !== undefined) data.portfolioAccess = b.portfolioAccess
  if (b.enabled !== undefined) data.enabled = b.enabled
  if (b.sttEnabled !== undefined) data.sttEnabled = b.sttEnabled && !!info.stt
  if (b.limits?.dailyRequests !== undefined) data.dailyRequestLimit = b.limits.dailyRequests
  if (b.limits?.dailyTokens !== undefined) data.dailyTokenLimit = b.limits.dailyTokens
  if (b.limits?.maxTokensPerReply !== undefined) data.maxTokensPerReply = b.limits.maxTokensPerReply
  if (b.isDefault) await ctx.prisma.aiProviderConfig.updateMany({ where: { userId, NOT: { id } }, data: { isDefault: false } })
  if (b.isDefault !== undefined) data.isDefault = b.isDefault
  const out = await ctx.prisma.aiProviderConfig.update({ where: { id }, data })
  await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.config.updated', subject: id, detail: { fields: Object.keys(b).filter(k => k !== 'apiKey'), keyRotated: !!b.apiKey, keyCleared: destinationChanged && !b.apiKey && !!c.sealedKey } })
  return out
}

/** Revoke: the sealed key is wiped (not just hidden). */
export async function revokeConfig(ctx: AiCtx, userId: string, id: string) {
  const c = await ownedConfig(ctx.prisma, userId, id)
  await ctx.prisma.aiProviderConfig.update({ where: { id: c.id }, data: { sealedKey: null as unknown as Prisma.InputJsonValue, keyHint: null, keyOrigin: null, revokedAt: new Date(), enabled: false, isDefault: false, fallbackOrder: null } })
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
    const cc = conn
    const caps = await probeCapabilities(meteredChat(ctx, userId, c, req => chat(cc, { ...req, timeoutMs: 45_000 })), c.model, coerceIntent)
    if (!caps.basic) throw new AiError('BAD_RESPONSE', 'The model returned an empty answer')
    await ctx.prisma.aiProviderConfig.update({ where: { id }, data: { status: 'OK', lastTestAt: new Date(), lastError: null, capabilityLevel: caps.level, capabilities: toJsonSafe({ basic: caps.basic, tools: caps.tools, json: caps.json, notes: caps.notes, at: new Date().toISOString() }) as Prisma.InputJsonValue } })
    return { ok: true, latencyMs: Date.now() - started, model: c.model, capabilityLevel: caps.level, capabilities: { basic: caps.basic, tools: caps.tools, json: caps.json }, notes: caps.notes,
      message: caps.level === 'FULL' ? 'Basic reply, tool calling and structured intents all passed.' : 'Connected, but this model failed the tool-calling and/or structured-intent probe: HELM will use it for answers only and handle actions with the structured (no-AI) parser.' }
  } catch (e) {
    const code = e instanceof AiError ? e.code : (e as { helm?: { code: string } }).helm?.code ?? 'ERROR'
    const message = (e as { helm?: { message: string } }).helm?.message ?? safeMsg(e, conn?.apiKey)
    await ctx.prisma.aiProviderConfig.update({ where: { id }, data: { status: code === 'AUTH' ? 'INVALID_KEY' : code === 'BUDGET' ? c.status : 'ERROR', lastTestAt: new Date(), lastError: `${code}: ${message}`.slice(0, 300) } })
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

// ---------------- Hard budget: reserve before EVERY provider request, reconcile after ----------------
/** Conservative token estimate for one request: prompt (+tools) at ~3 chars/token plus the full reply allowance. */
export const estimateTokens = (req: Pick<ChatRequest, 'messages' | 'tools' | 'maxTokens'>) => Math.ceil(JSON.stringify(req.messages).length / 3) + (req.tools?.length ? Math.ceil(JSON.stringify(req.tools).length / 3) : 0) + (req.maxTokens ?? 800)

/**
 * Atomic reservation: one conditional UPDATE (row-locked by Postgres) increments the request count and reserves the
 * estimated tokens only if BOTH daily limits still hold. Concurrent requests serialize on the row; none can overshoot.
 */
export async function reserveBudget(prisma: PrismaClient, userId: string, c: Pick<AiProviderConfig, 'id' | 'dailyRequestLimit' | 'dailyTokenLimit'>, est: number): Promise<boolean> {
  const day = today()
  await prisma.$executeRaw`INSERT INTO "AiUsage" (id, "userId", "configId", day) VALUES (${`u${randomBytes(12).toString('hex')}`}, ${userId}, ${c.id}, ${day}) ON CONFLICT ("userId", "configId", day) DO NOTHING`
  const n = await prisma.$executeRaw`UPDATE "AiUsage" SET requests = requests + 1, "reservedTokens" = "reservedTokens" + ${est}
    WHERE "userId" = ${userId} AND "configId" = ${c.id} AND day = ${day}
      AND requests + 1 <= ${c.dailyRequestLimit} AND "inputTokens" + "outputTokens" + "reservedTokens" + ${est} <= ${c.dailyTokenLimit}`
  return n === 1
}
async function settleBudget(prisma: PrismaClient, userId: string, configId: string, est: number, used: { inputTokens: number; outputTokens: number } | null, day: string) {
  await prisma.$executeRaw`UPDATE "AiUsage" SET "reservedTokens" = GREATEST(0, "reservedTokens" - ${est}), "inputTokens" = "inputTokens" + ${used?.inputTokens ?? 0}, "outputTokens" = "outputTokens" + ${used?.outputTokens ?? 0}, failures = failures + ${used ? 0 : 1}
    WHERE "userId" = ${userId} AND "configId" = ${configId} AND day = ${day}`
}
/** Wraps a provider call so that every single request (each tool-loop step, each probe) is budgeted first. */
export function meteredChat(ctx: Pick<AiCtx, 'prisma'>, userId: string, c: Pick<AiProviderConfig, 'id' | 'dailyRequestLimit' | 'dailyTokenLimit' | 'label'>, inner: (req: ChatRequest) => Promise<ChatResult>) {
  return async (req: ChatRequest): Promise<ChatResult> => {
    const est = estimateTokens(req)
    const day = today()
    if (!(await reserveBudget(ctx.prisma, userId, c, est))) throw new AiError('BUDGET', `Daily AI budget for ${c.label} reached (requests or tokens). No request was sent.`)
    let r: ChatResult
    try { r = await inner(req) } catch (e) { await settleBudget(ctx.prisma, userId, c.id, est, null, day).catch(() => undefined); throw e }
    await settleBudget(ctx.prisma, userId, c.id, est, r.usage, day)
    return r
  }
}

export async function usageToday(prisma: PrismaClient, userId: string) {
  const rows = await prisma.aiUsage.findMany({ where: { userId, day: today() } })
  return new Map(rows.map(r => [r.configId, r]))
}

/**
 * Candidate connections: the user's DEFAULT connection only, plus the connections the user explicitly opted into as
 * fallbacks (fallbackOrder, in that order). There is no automatic fallback to any other (possibly paid) provider.
 */
async function candidates(prisma: PrismaClient, userId: string) {
  const cs = await prisma.aiProviderConfig.findMany({ where: { userId, revokedAt: null, enabled: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })
  const def = cs.find(c => c.isDefault) ?? null
  const fallbacks = cs.filter(c => c !== def && c.fallbackOrder !== null).sort((a, b) => a.fallbackOrder! - b.fallbackOrder!)
  const usage = await usageToday(prisma, userId)
  const ok: AiProviderConfig[] = [], limited: string[] = []
  for (const c of [...(def ? [def] : []), ...fallbacks]) {
    const u = usage.get(c.id)
    if (u && (u.requests >= c.dailyRequestLimit || u.inputTokens + u.outputTokens + u.reservedTokens >= c.dailyTokenLimit)) limited.push(c.label)
    else ok.push(c)
  }
  return { ok, limited, any: cs.length > 0, skipped: cs.filter(c => c !== def && c.fallbackOrder === null).map(c => c.label) }
}

/** Explicit, ordered fallback list (opt-in). Anything not listed is never used automatically. */
export async function setFallbacks(ctx: AiCtx, userId: string, configIds: string[]) {
  const mine = await ctx.prisma.aiProviderConfig.findMany({ where: { userId, revokedAt: null }, select: { id: true, isDefault: true } })
  const ids = configIds.filter((id, i) => configIds.indexOf(id) === i)
  for (const id of ids) if (!mine.some(m => m.id === id)) throw httpErr(404, 'NOT_FOUND', 'AI connection not found')
  if (ids.some(id => mine.find(m => m.id === id)!.isDefault)) throw httpErr(400, 'AI_FALLBACK', 'The default connection is always tried first; list only other connections as fallbacks')
  await ctx.prisma.$transaction([
    ctx.prisma.aiProviderConfig.updateMany({ where: { userId }, data: { fallbackOrder: null } }),
    ...ids.map((id, i) => ctx.prisma.aiProviderConfig.update({ where: { id }, data: { fallbackOrder: i + 1 } })),
  ])
  await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.fallback.updated', detail: { count: ids.length } })
  return { fallbackConfigIds: ids }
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

export function makeTools(ctx: AiCtx, userId: string, channel: string, marketContext?: ReturnType<typeof priorResearch>, deviceId: string | null = null, inputText = '') {
  const ectx = { prisma: ctx.prisma, key: ctx.key, adapters: ctx.adapters }
  const findAgent = async (name: string) => {
    const all = await ctx.prisma.agent.findMany({ where: { userId, status: { not: 'ARCHIVED' } } })
    const n = name.toLowerCase().trim()
    return all.find(a => a.id === name) ?? all.find(a => a.name.toLowerCase() === n) ?? all.find(a => a.name.toLowerCase().includes(n)) ?? null
  }
  const tools: Record<string, (args: Record<string, unknown>) => Promise<ToolOutcome>> = {
    async market_brief(a) {
      return ctx.research ? runBrief(ctx.research, userId, a) : { result: { error: 'CoinGecko market research is currently unavailable.' } }
    },
    async research_market(a) {
      if (!ctx.research?.enabled) return { result: { error: 'CoinGecko market research is currently unavailable.' } }
      const previous = marketContext?.query.assets
      const assets = Array.isArray(a.assets) ? a.assets.flatMap(x => x === 'them' && previous ? previous : [x === 'it' ? previous?.[0] : x]) : a.assets
      return runResearch(ctx.research, userId, { ...a, assets, days: a.days ?? marketContext?.query.days }, marketContext)
    },
    async get_portfolio(a) {
      const parsed = z.object({ account: z.string().trim().min(1).max(80).optional() }).strict().safeParse(a)
      if (!parsed.success) return { result: { error: 'Use a valid account alias or exchange name.' } }
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const hint = parsed.data.account?.toLowerCase()
      const accounts = portfolio.accounts.filter(a => !hint || a.alias.toLowerCase() === hint || a.provider.toLowerCase() === hint)
      if (hint && !accounts.length) return { result: { error: 'No connected account matches that exchange or alias.' } }
      const ids = new Set(accounts.map(a => a.accountId))
      const r = {
        netLiquidationUsd: (hint ? sum(accounts.map(a => a.valueUsd)) : portfolio.netLiquidationUsd).toFixed(2),
        unrealizedPnlUsd: (hint ? sum(accounts.map(a => a.unrealizedPnlUsd)) : portfolio.unrealizedPnlUsd).toFixed(2),
        grossDerivativeExposureUsd: (hint ? sum(accounts.map(a => a.derivativeNotionalUsd)) : portfolio.grossDerivativeExposureUsd).toFixed(2),
        accounts: accounts.slice(0, 20).map(a => ({ alias: a.alias, provider: a.provider, environment: a.environment, valueUsd: a.valueUsd.toFixed(2), positions: a.positions, error: a.error, unvalued: a.unvalued })),
        accountsCount: accounts.length, asOf: portfolio.asOf,
        topExposures: portfolio.exposures.flatMap(e => {
          const parts = e.byAccount.filter(p => ids.has(p.accountId))
          return parts.length ? [{ asset: e.asset, netUsd: (hint ? sum(parts.map(p => p.usd)) : e.netDirectionalUsd).toFixed(2) }] : []
        }).slice(0, 5),
      }
      return { result: r, card: { kind: 'info', data: { title: 'Portfolio', ...r } } }
    },
    async get_balances(a) {
      const parsed = z.object({ account: z.string().trim().min(1).max(80).optional(), asset: z.string().regex(/^[a-z0-9]{2,12}$/i).optional() }).strict().safeParse(a)
      if (!parsed.success) return { result: { error: 'Specify a valid symbol or account alias.' } }
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const hint = parsed.data.account?.toLowerCase()
      const filter = parsed.data.asset?.toUpperCase()
      const accounts = new Map(portfolio.accounts.filter(a => !hint || a.provider === hint || a.alias.toLowerCase() === hint).map(a => [a.accountId, a]))
      if (hint && !accounts.size) return { result: { error: 'No connected account matches that exchange or alias.' } }
      const balances = portfolio.valuations.filter(v => accounts.has(v.accountId) && (!filter || v.asset === filter)).slice(0, 20).map(v => {
        const account = accounts.get(v.accountId)!
        return { asset: v.asset, amount: v.amount.toFixed(), valueUsd: v.value?.toFixed(2) ?? null, valuationSource: v.rateSource, account: account.alias, environment: account.environment }
      })
      return { result: { balances, asOf: portfolio.asOf }, card: { kind: 'info', data: { title: 'Balances', balances, asOf: portfolio.asOf } } }
    },
    async get_positions(a) {
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const c = compass(portfolio)
      const accounts = new Map(portfolio.accounts.map(x => [x.accountId, x]))
      const hint = typeof a.account === 'string' ? a.account.toLowerCase() : null
      const rows = portfolio.positions.filter(p => !p.quantity.isZero()).filter(p => !hint || accounts.get(p.accountId)?.alias.toLowerCase() === hint || accounts.get(p.accountId)?.provider === hint).slice(0, 20).map(p => ({
        account: accounts.get(p.accountId)?.alias, environment: accounts.get(p.accountId)?.environment, instrument: p.instrumentId, side: p.side, quantity: p.quantity.abs().toFixed(), entry: p.entryPrice?.toFixed() ?? null, unrealizedPnl: p.unrealizedPnl?.toFixed(2) ?? null,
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
      const args = z.object({ side: z.enum(['BUY', 'SELL']), asset: z.string().regex(/^[a-z0-9]{2,12}$/i), notional_usd: z.number().finite().positive().max(1_000_000),
        margin_usd: z.number().finite().positive().max(1_000_000).optional(),
        quantity: z.number().finite().positive().max(1_000_000_000_000).optional(), limit_price: z.number().finite().positive().optional(),
        product: z.enum(['spot', 'perp']).optional(), leverage: z.number().finite().min(1).max(20).optional(),
        stop_pct: z.number().finite().min(.1).max(50).optional(), account: z.string().max(80).optional() }).partial({ notional_usd: true }).strict().safeParse(a)
      if (!args.success) return { result: { error: 'A valid asset, side and USD order value are required.' }, card: { kind: 'clarify', data: { question: 'Which asset, side and USD order value should I preview?' } } }
      const { side, notional_usd, margin_usd, quantity, limit_price, product = 'spot', leverage, stop_pct, account } = args.data
      const asset = args.data.asset.toUpperCase()
      if (/\b(?:close|reduce|trim)\b/i.test(inputText)) return { result: { error: 'Use the position reduction tool for an existing position.' } }
      if ([notional_usd, margin_usd, quantity].filter(x => x != null).length !== 1) return { result: { error: 'Specify exactly one of order value, margin, or asset quantity.' } }
      if (/\blimit\b/i.test(inputText) && !limit_price) return { result: { error: 'Limit price is missing.' }, card: { kind: 'clarify', data: { question: 'What is your limit price?' } } }
      if (/\bmargin\b/i.test(inputText) && /\b(?:long|short|leverage)\b/i.test(inputText) && !margin_usd) return { result: { error: 'Please restate the margin amount and leverage.' } }
      if (leverage && leverage > 1 && product !== 'perp') return { result: { error: 'Leverage requires a perpetual instrument.' }, card: { kind: 'clarify', data: { question: 'Did you mean a perpetual position?' } } }
      if (margin_usd && (product !== 'perp' || !leverage)) return { result: { error: 'Provide the leverage for that margin allocation.' }, card: { kind: 'clarify', data: { question: 'What leverage should I use for the margin you specified?' } } }
      const notional = margin_usd ? margin_usd * leverage! : notional_usd
      if (notional && notional > 1_000_000) return { result: { error: 'The resulting order value exceeds HELM’s preview limit.' } }
      const accts = await listAccounts(ctx.prisma, ctx.key, ctx.adapters, userId)
      const pick = pickAccount(accts, account, product)
      if ('none' in pick) return { result: { error: 'No demo/simulated account that can trade. Connect one or start a simulated account.' } }
      if ('options' in pick) return { result: { needsAccount: true, options: accountOpts(pick.options!) }, card: { kind: 'clarify', data: { question: 'Which account?', options: accountOpts(pick.options!), draft: { side, asset, notional, product } } } }
      const la = pick.account
      const ticket = { accountId: la.account.id, instrumentId: instrumentIdFor(la.account.provider as VenueId, la.account.environment, asset, product), side,
        notional: notional ? String(notional) : null, quantity: quantity ? String(quantity) : null, limitPrice: limit_price ? String(limit_price) : null,
        leverage: leverage ? String(leverage) : null, stopOffsetPercent: stop_pct ? String(stop_pct) : null }
      const p = await previewTrade(ectx, userId, ticket, deviceId)
      await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.preview_prepared', subject: p.proposalId, detail: { channel, instrumentId: ticket.instrumentId, side } })
      const safe = toJsonSafe(p) as Record<string, unknown>
      return { result: { prepared: true, proposalId: p.proposalId, verdict: (p.risk as { verdict: string }).verdict, account: la.account.alias, instrument: ticket.instrumentId, note: 'Prepared only. The user must review and confirm it in HELM.' }, card: { kind: 'preview', data: { preview: safe, ticket, account: { id: la.account.id, alias: la.account.alias, environment: la.account.environment } } } }
    },
    async prepare_position_close(a) {
      const args = z.object({ asset: z.string().regex(/^[a-z0-9]{2,12}$/i), fraction: z.number().positive().max(1),
        side: z.enum(['LONG', 'SHORT']).optional(), account: z.string().max(80).optional() }).strict().safeParse(a)
      if (!args.success) return { result: { error: 'Specify a position and the fraction to reduce.' } }
      const { asset, fraction, side, account } = args.data
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const accounts = new Map(portfolio.accounts.map(item => [item.accountId, item]))
      const matching = portfolio.positions.filter(p => {
        const connected = accounts.get(p.accountId)
        const instrument = p.instrumentId.split(':')
        return instrument[1] === 'perp' && instrument[2]?.split('-')[0] === asset.toUpperCase() && !p.quantity.isZero()
          && (!side || p.side === side) && (!account || connected?.alias.toLowerCase().includes(account.toLowerCase()) || connected?.provider === account.toLowerCase())
      })
      if (!matching.length) return { result: { error: 'No matching open perpetual position was found.' } }
      if (matching.length > 1) {
        const question = 'Which account and position direction should I reduce?'
        return { result: { error: question }, card: { kind: 'clarify', data: { question, options: matching.slice(0, 6).map(p => ({ id: p.accountId, alias: `${accounts.get(p.accountId)?.alias ?? 'Account'} · ${p.side}` })) } } }
      }
      const p = matching[0]!
      if (portfolio.positions.some(other => other.accountId === p.accountId && other.instrumentId === p.instrumentId && other.side !== p.side && !other.quantity.isZero())) {
        return { result: { error: 'This instrument has both long and short legs. Review and reduce the intended position directly in the exchange.' } }
      }
      const preview = await previewTrade(ectx, userId, { accountId: p.accountId, instrumentId: p.instrumentId, side: p.side === 'SHORT' ? 'BUY' : 'SELL', fraction: String(fraction), reduceOnly: true }, deviceId)
      await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.close_preview_prepared', subject: preview.proposalId, detail: { channel, fraction } })
      return { result: { prepared: true, account: accounts.get(p.accountId)?.alias, instrument: p.instrumentId, fraction },
        card: { kind: 'preview', data: { preview: toJsonSafe(preview) } } }
    },
    async prepare_protection(a) {
      const input = z.object({ asset: z.string().regex(/^[a-z0-9]{2,12}$/i).optional(), stop_pct: z.number().finite().min(.1).max(50).optional(),
        stop_price: z.number().finite().positive().optional() }).strict().safeParse(a)
      if (!input.success || Boolean(input.data.stop_pct) === Boolean(input.data.stop_price)) {
        const question = 'What stop price or stop percentage should I use?'
        return { result: { error: question }, card: { kind: 'clarify', data: { question } } }
      }
      const { portfolio } = await cachedPortfolio(ctx.prisma, ctx.key, ctx.adapters, userId)
      const c = compass(portfolio)
      const asset = input.data.asset?.toUpperCase()
      const target = c.unprotected.filter(u => !asset || u.instrumentId.split(':')[2]?.split('-')[0] === asset)
      if (!target.length) return { result: { message: asset ? `No unprotected ${asset} position` : 'Every open position already has a protective stop.' } }
      if (target.length > 1) return { result: { needsPosition: true, options: target.map(t => t.instrumentId) }, card: { kind: 'clarify', data: { question: 'Which position?', options: target.map(t => ({ id: `${t.accountId}|${t.instrumentId}`, alias: t.instrumentId })) } } }
      const t = target[0]!
      const p = await previewProtectExisting(ectx, userId, { accountId: t.accountId, instrumentId: t.instrumentId,
        stopOffsetPercent: input.data.stop_pct?.toString(), stopPrice: input.data.stop_price?.toString() }, deviceId)
      await audit(ctx.prisma, { userId, actor: 'user', action: 'ai.protection_prepared', subject: p.proposalId, detail: { channel, instrumentId: t.instrumentId } })
      return { result: { prepared: true, proposalId: p.proposalId, instrument: t.instrumentId, note: 'Prepared only; the user confirms.' }, card: { kind: 'preview', data: { preview: toJsonSafe(p), protect: true } } }
    },
    async draft_agent(a) {
      const parsed = AgentSpecSchema.safeParse(a)
      if (!parsed.success) return { result: { error: 'Invalid agent draft', issues: parsed.error.issues.slice(0, 4).map(i => `${i.path.join('.')}: ${i.message}`) } }
      return draftAgentCard(ctx, userId, parsed.data)
    },
    /** PROPOSE only. Nothing changes until the user confirms on the card (companion) or on the glasses. */
    async propose_agent_change(a) {
      const action = a.action === 'resume' ? 'resume' : a.action === 'edit' ? 'edit' : 'pause'
      const name = String(a.agent ?? '')
      const note = 'Nothing has changed yet. Monitoring changes only when you confirm in HELM. Existing exchange orders and stops are never changed by pausing.'
      if (/^all$/i.test(name)) {
        if (action !== 'pause') return { result: { error: 'Only "pause all" is supported for all agents' } }
        const rows = await ctx.prisma.agent.findMany({ where: { userId, status: 'ACTIVE' }, select: { id: true, name: true, category: true } })
        const guardians = rows.filter(r => r.category === 'guardian').map(r => r.name)
        return { result: { proposed: 'pause all', activeAgents: rows.length, requiresUserConfirmation: true, note }, card: { kind: 'agent_control', data: { action: 'pause', all: true, count: rows.length, guardian: guardians.length > 0, guardians, requiresConfirm: true, note, warning: guardians.length ? `This includes Guardian agent(s) (${guardians.join(', ')}): portfolio protection monitoring would stop.` : null } } }
      }
      const ag = await findAgent(name)
      if (!ag) return { result: { error: 'No agent with that name' } }
      const guardian = ag.category === 'guardian'
      return {
        result: { proposed: `${action} ${ag.name}`, currentStatus: ag.status, requiresUserConfirmation: true, note },
        card: { kind: 'agent_control', data: { action, id: ag.id, name: ag.name, category: ag.category, status: ag.status, version: ag.currentVersion, guardian, requiresConfirm: true, note,
          warning: guardian && action !== 'resume' ? `${ag.name} is a Guardian agent: ${action === 'pause' ? 'pausing stops its portfolio-protection monitoring' : 'editing pauses it until you approve the new version'}.` : null } },
      }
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
    if (t.intent === 'PLACE_ORDER' && t.asset && t.side && (t.notional || t.quantity) && t.product !== 'stock') {
      if (t.notional && /\bmargin\b/i.test(text)) {
        const o = await run('prepare_trade', { side: t.side, asset: t.asset, margin_usd: Number(t.notional), product: t.product, leverage: t.leverage ? Number(t.leverage) : undefined, limit_price: t.limitPrice ? Number(t.limitPrice) : undefined, account: t.provider ?? undefined })
        const result = o.result as { prepared?: boolean; error?: string; needsAccount?: boolean }
        return { text: result.prepared ? 'Review the order value and required margin before confirming.' : result.needsAccount ? 'Which account should I use?' : result.error ?? 'The preview is unavailable.', cards: o.card ? [o.card] : [], intent: null }
      }
      intent = { type: 'PREPARE_TRADE', side: t.side, asset: t.asset, notionalUsd: t.notional ? Number(t.notional) : undefined, quantity: t.quantity ? Number(t.quantity) : undefined, product: t.product === 'perp' ? 'perp' : 'spot', leverage: t.leverage ? Number(t.leverage) : undefined, stopPct: t.stopOffsetPercent ? Number(t.stopOffsetPercent) : undefined, limitPrice: t.limitPrice ? Number(t.limitPrice) : undefined, accountHint: t.provider ?? undefined }
    }
    else if ((t.intent === 'CLOSE_POSITION' || t.intent === 'REDUCE_POSITION') && t.asset && t.fraction) {
      const side = /\bshort\b/i.test(text) ? 'SHORT' : /\blong\b/i.test(text) ? 'LONG' : undefined
      intent = { type: 'PREPARE_CLOSE', asset: t.asset, fraction: Number(t.fraction), side, accountHint: t.provider ?? undefined }
    }
    else if (t.intent === 'PREPARE_PROTECTION') {
      const stop = text.match(/\bstop(?:[- ]loss)?\s+(?:at|to)\s+\$?([\d,]+(?:\.\d+)?)(?![\d,.])\s*(%|percent\b)?/i)
      const numeric = stop ? Number(stop[1]!.replace(/,/g, '')) : undefined
      if (t.stopOffsetPercent || numeric) intent = { type: 'PREPARE_PROTECT', asset: t.asset ?? undefined,
        stopPct: t.stopOffsetPercent ? Number(t.stopOffsetPercent) : stop?.[2] ? numeric : undefined,
        stopPrice: !t.stopOffsetPercent && !stop?.[2] ? numeric : undefined }
    }
    else if (t.intent === 'QUERY_PORTFOLIO') intent = { type: 'QUERY_PORTFOLIO', accountHint: t.provider ?? undefined }
    else if (t.intent === 'QUERY_BALANCE') intent = { type: 'QUERY_BALANCE', asset: t.asset ?? undefined, accountHint: t.provider ?? undefined }
    else if (t.intent === 'QUERY_POSITIONS') intent = { type: 'QUERY_POSITIONS', accountHint: t.provider ?? undefined }
    else if (t.intent === 'QUERY_UNPROTECTED' || t.intent === 'QUERY_EXPOSURE') intent = { type: 'QUERY_RISK' }
  }
  if (!intent) return null
  return { ...(await handleIntent(ctx, userId, intent, run, tools)), intent }
}

export async function handleIntent(ctx: AiCtx, userId: string, intent: HelmIntent, run: (n: string, a: Record<string, unknown>) => Promise<ToolOutcome>, tools: ReturnType<typeof makeTools>): Promise<{ text: string; cards: Card[] }> {
  const cards: Card[] = []
  const take = (o: ToolOutcome) => { if (o.card) cards.push(o.card); return o.result as Record<string, unknown> }
  switch (intent.type) {
    case 'QUERY_PORTFOLIO': { const r = take(await run('get_portfolio', { account: intent.accountHint })); return { text: r.error ? String(r.error) : `Net value $${r.netLiquidationUsd} across ${r.accountsCount} account(s). Unrealized PnL $${r.unrealizedPnlUsd}.`, cards } }
    case 'QUERY_BALANCE': {
      const r = take(await run('get_balances', { account: intent.accountHint, asset: intent.asset }))
      const balances = r.balances as Array<{ asset: string; amount: string; account: string; environment: string }> | undefined
      const text = r.error ? String(r.error) : balances?.length ? balances.slice(0, 5).map(b => `${b.amount} ${b.asset} · ${b.account} (${b.environment})`).join('\n') : 'No matching balances.'
      return { text, cards }
    }
    case 'QUERY_POSITIONS': { const r = take(await run('get_positions', { account: intent.accountHint })); const ps = r.positions as Array<Record<string, unknown>>; return { text: ps.length ? ps.map(p => `${p.side} ${p.quantity} ${p.instrument} (${p.account})${p.protected ? '' : ' — no stop'}`).join('\n') : 'No open positions.', cards } }
    case 'QUERY_PRICE': { const r = take(await run('get_price', { asset: intent.asset })); return { text: r.priceUsdt ? `${r.asset} is ${r.priceUsdt} USDT (${r.change24hPct ?? '?'}% 24h, ${r.source}).` : `No price available for ${r.asset}.`, cards } }
    case 'QUERY_RISK': { const r = take(await run('get_risk', {})); const u = r.unprotectedPositions as unknown[]; const n = r.nearLiquidation as unknown[]; return { text: `${u.length} unprotected position(s), ${n.length} near liquidation.${r.largestDirectional ? ` Largest exposure: ${(r.largestDirectional as { asset: string; netUsd: string }).asset} $${(r.largestDirectional as { netUsd: string }).netUsd}.` : ''}`, cards } }
    case 'QUERY_AGENTS': { const r = take(await run('list_agents', {})); const a = r.agents as Array<Record<string, unknown>>; return { text: a.length ? a.map(x => `${x.name}: ${x.status}${x.lastOutcome ? ` (${x.lastOutcome})` : ''}`).join('\n') : 'No agents yet. Try “alert me when BTC goes above 100k”.', cards } }
    case 'QUERY_ACTIVITY': { const rows = await ctx.prisma.agentDecision.findMany({ where: { userId }, orderBy: { at: 'desc' }, take: 5 }); return { text: rows.length ? rows.map(r => `• ${r.message}`).join('\n') : 'No recent agent activity.', cards } }
    case 'PREPARE_TRADE': { const r = take(await run('prepare_trade', { side: intent.side, asset: intent.asset, notional_usd: intent.notionalUsd, quantity: intent.quantity, product: intent.product, leverage: intent.leverage, stop_pct: intent.stopPct, limit_price: intent.limitPrice, account: intent.accountHint })); return { text: r.prepared ? `Prepared a ${intent.side} ${intent.asset} preview on ${r.account} (risk: ${r.verdict}). Review and confirm it yourself — nothing was sent.` : r.needsAccount ? 'Which account should I use?' : String(r.error ?? 'Could not prepare that.'), cards } }
    case 'PREPARE_CLOSE': { const r = take(await run('prepare_position_close', { asset: intent.asset, fraction: intent.fraction, side: intent.side, account: intent.accountHint })); return { text: r.prepared ? 'Review this reduce-only order and confirm when ready.' : String(r.error ?? 'Could not prepare that position reduction.'), cards } }
    case 'PREPARE_PROTECT': { const r = take(await run('prepare_protection', { asset: intent.asset, stop_pct: intent.stopPct, stop_price: intent.stopPrice })); return { text: r.prepared ? `Prepared a reduce-only stop for ${r.instrument}. Review and confirm it.` : String(r.message ?? r.error ?? 'Which position?'), cards } }
    case 'CREATE_AGENT': { const r = take(await draftAgentCard(ctx, userId, intent.spec)); return { text: r.drafted ? `Drafted “${r.name}”: ${String(r.summary).replace(/\.+$/, "")}. Review it and Save & approve — it will not run until you do.` : String(r.error), cards } }
    case 'PAUSE_AGENT':
    case 'RESUME_AGENT': {
      const action = intent.type === 'PAUSE_AGENT' ? 'pause' : 'resume'
      const r = take(await run('propose_agent_change', { agent: intent.agent, action }))
      return { text: r.error ? String(r.error) : `Confirm to ${action} ${intent.agent === 'all' ? 'all active agents' : intent.agent}. Nothing has changed yet.`, cards }
    }
    case 'EXPLAIN_AGENT': { const r = take(await run('explain_agent', { agent: intent.agent })); if (r.error) return { text: String(r.error), cards }; const l = r.latest as { outcome: string; conditionMet: boolean | null } | null; return { text: l ? `${r.agent}: last evaluation ${l.outcome}${l.conditionMet === false ? ' (condition not met)' : ''}.` : `${r.agent} has not been evaluated yet.`, cards: [...cards, { kind: 'info', data: { title: `Why: ${r.agent}`, latest: r.latest } }] } }
    case 'CLARIFY': return { text: intent.question, cards: [{ kind: 'clarify', data: { question: intent.question, options: intent.options.map(o => ({ id: o, alias: o })) } }] }
    case 'ANSWER': return { text: intent.text, cards }
    case 'UNKNOWN': return { text: `I didn't understand that. ${intent.reason !== 'Not understood' ? intent.reason + '. ' : ''}Try “what's my portfolio”, “buy $50 of BTC”, or “alert me when ETH drops below 2500”.`, cards }
  }
}

const LIMITED_PROMPT = 'You are HELM Intelligence in answer-only mode. Answer general questions about trading concepts and HELM briefly (max 4 sentences). You cannot see the user\'s accounts and cannot prepare, place or change anything; for actions tell the user to type a structured command such as “buy $50 of BTC” or “pause all agents”. Never ask for passwords, 2FA codes or keys.'
const NO_AI_HELP = 'Without an AI provider I understand structured commands: “portfolio”, “positions”, “price of BTC”, “risk”, “buy $50 of BTC”, “alert me when ETH drops below 2500”, “pause all agents”, “why didn’t my BTC agent trigger”. Connect your own AI key in Settings → AI Intelligence for free-form questions.'

// ---------------- Conversation turn ----------------

export interface ChatTurnOut { conversationId: string; text: string; cards: Card[]; engine: 'deterministic' | 'llm' | 'safety'; provider: string | null; model: string | null; fallback: string | null; usage: { inputTokens: number; outputTokens: number; calls: number } | null; toolCalls: Array<{ name: string; ok: boolean; error?: string }> }

function archiveCards(cards: readonly Card[]) {
  return cards.map(card => card.kind === 'preview' && card.data.preview && typeof card.data.preview === 'object'
    ? { ...card, data: { ...card.data, preview: { ...card.data.preview, confirmToken: null, canConfirm: false } } }
    : card)
}

export async function chatTurn(ctx: AiCtx, userId: string, b: { message: string; conversationId?: string | null; channel?: 'web' | 'g2' | 'voice'; preferAi?: boolean; deviceId?: string | null }): Promise<ChatTurnOut> {
  const channel = b.channel ?? 'web'
  const deviceId = b.deviceId ?? null
  const text = b.message.trim().slice(0, 2000)
  let conv = b.conversationId ? await ctx.prisma.aiConversation.findFirst({ where: { id: b.conversationId, userId, deviceId } }) : null
  if (b.conversationId && !conv) throw httpErr(404, 'NOT_FOUND', 'Conversation not found')
  if (!conv) conv = await ctx.prisma.aiConversation.create({ data: { userId, channel, deviceId, title: text.slice(0, 60) || 'Conversation' } })
  const scope = { conversationId: conv.id, userId }
  const orderBy = [{ at: 'desc' }, { id: 'desc' }] as const
  const history = b.conversationId ? await ctx.prisma.aiMessage.findMany({ where: scope, orderBy: [...orderBy], take: 12 }) : []
  let marketContext = priorResearch(history)
  if (!marketContext && history.length === 12) {
    const lastMarket = await ctx.prisma.aiMessage.findFirst({
      where: { ...scope, role: 'assistant', OR: [
        { cards: { array_contains: [{ kind: 'market' }] } },
        { cards: { array_contains: [{ kind: 'clarify', data: { market: {} } }] } },
      ] },
      orderBy: [...orderBy], select: { role: true, cards: true },
    })
    if (lastMarket) marketContext = priorResearch([lastMarket])
  }
  await ctx.prisma.aiMessage.create({ data: { conversationId: conv.id, userId, role: 'user', content: text } })
  const tools = makeTools(ctx, userId, channel, marketContext, deviceId, text)
  const done = async (o: Omit<ChatTurnOut, 'conversationId'>, intent?: HelmIntent | null) => {
    await ctx.prisma.aiMessage.create({ data: { conversationId: conv!.id, userId, role: 'assistant', content: o.text.slice(0, 4000), cards: toJsonSafe(archiveCards(o.cards)) as Prisma.InputJsonValue, intent: intent ? (intent as unknown as Prisma.InputJsonValue) : undefined, engine: o.engine, provider: o.provider, model: o.model, inputTokens: o.usage?.inputTokens ?? 0, outputTokens: o.usage?.outputTokens ?? 0, fallback: o.fallback } })
    await ctx.prisma.aiConversation.update({ where: { id: conv!.id }, data: { updatedAt: new Date() } })
    return { conversationId: conv!.id, ...o }
  }
  const refusal = safetyRefusal(text)
  if (refusal) return done({ text: refusal, cards: [], engine: 'safety', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })
  if (/\b(?:latest news|news about|crypto news|headlines|what news|what caused)\b/i.test(text)) {
    return done({ text: 'HELM does not have a verified news feed for this request. Ask for market data to see the observed price and volume changes.', cards: [], engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })
  }
  const alert = ctx.research?.enabled ? priceAlertPhrase(text) : undefined
  if (alert && ctx.research && (alert.once || !await ctx.prisma.tradingAccount.count({ where: { userId, connection: { deletedAt: null } } }))) {
    const o = await runResearch(ctx.research, userId, { view: 'overview', days: 7, assets: [alert.asset] }, marketContext)
    const series = o.card?.kind === 'market' ? o.card.data.series as Array<{ id: string; name: string }> : []
    const coin = series[0]
    const question = coin ? `${coin.name} at or ${alert.direction} $${alert.thresholdUsd.toLocaleString('en-US', { maximumSignificantDigits: 10 })}. Enable this one-time alert?` : ''
    const options = { engine: 'deterministic' as const, provider: null, model: null, fallback: null, usage: null, toolCalls: [] }
    if (coin) return done({ ...options, text: question, cards: [{ kind: 'price_alert', data: { assetId: coin.id, name: coin.name, direction: alert.direction, thresholdUsd: alert.thresholdUsd } }] })
    return done({ ...options, text: `${researchSummary(o)} Repeat the alert with the asset’s exact CoinGecko ID if needed.`, cards: [] })
  }
  if (/\b(?:long|short|leverage)\b/i.test(text) && /(?:\$\s*\d|\b\d[\d,.]*\s*(?:dollars?|usd)\b)/i.test(text)
    && /\b(?:open|enter|buy|sell|prepare)\b/i.test(text) && !/\b(?:margin|notional|position (?:size|value)|order (?:size|value))\b/i.test(text)) {
    const question = 'Is that dollar amount the total position value (notional) or the margin you want to allocate? Include the exchange when you repeat the request.'
    return done({ text: question, cards: [{ kind: 'clarify', data: { question } }], engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })
  }

  // Hybrid: clear structured commands are handled deterministically (fast, free, no key needed).
  const levelRequest = marketLevelRequest(text, marketContext)
  const askMarket = levelRequest?.query ?? deterministicResearch(text, marketContext)
  const clarification = marketChartClarification(text, Boolean(marketContext?.coins.length), Boolean(askMarket))
  if (clarification) {
    return done({ text: clarification.question, cards: [{ kind: 'clarify', data: clarification }], engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })
  }
  if (levelRequest && !levelRequest.query) {
    const level = levelRequest.mark === 'both' ? 'support and resistance' : levelRequest.mark
    const question = `Which token should I mark ${level} for?`
    return done({ text: question, cards: [{ kind: 'clarify', data: { question, market: pendingChartAsset(levelRequest.days, levelRequest.mark) } }], engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })
  }
  if ((levelRequest || (askMarket && /\b(?:chart|plot|graph|candles?|candlesticks?)\b/i.test(text))) && !ctx.research?.enabled) {
    return done({ text: 'CoinGecko market research is currently unavailable.', cards: [], engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] })
  }
  const askBrief = deterministicBrief(text)
  const marketQuery = ctx.research?.enabled ? askMarket : undefined
  const brief = ctx.research?.enabled ? askBrief : undefined
  const publicResearch = Boolean(marketQuery || brief)
  const deterministic = async () => {
    if ((marketQuery || brief) && ctx.research) {
      const o = brief ? await runBrief(ctx.research, userId, brief) : await runResearch(ctx.research, userId, marketQuery, marketContext)
      return { text: researchSummary(o), cards: o.card ? [o.card] : [], intent: null }
    }
    return deterministicTurn(ctx, userId, text, tools).catch(e => ({ text: (e as { helm?: { message: string } }).helm?.message ?? (e as Error).message, cards: [] as Card[], intent: null }))
  }
  let fallbackTurn: ReturnType<typeof deterministic> | undefined
  const fallback = () => fallbackTurn ??= deterministic()
  const preferAi = !marketQuery?.mark && (b.preferAi ?? (!marketQuery && (channel !== 'web' || Boolean(brief))))
  let det = preferAi ? null : await fallback()
  if (det) return done({ text: det.text, cards: det.cards, engine: 'deterministic', provider: null, model: null, fallback: null, usage: null, toolCalls: [] }, det.intent)

  const { ok, limited, any } = await candidates(ctx.prisma, userId)
  if (!ok.length) {
    det = await fallback()
    const why = !any ? null : limited.length ? `Daily AI limit reached for ${limited.join(', ')}` : 'AI connections are disabled'
    if (det) return done({ text: det.text, cards: det.cards, engine: 'deterministic', provider: null, model: null, fallback: why, usage: null, toolCalls: [] }, det.intent)
    if (!ctx.research?.enabled && (askBrief || (askMarket && askMarket.view !== 'overview'))) {
      return done({ text: 'CoinGecko market research is currently unavailable.', cards: [], engine: 'deterministic', provider: null, model: null, fallback: why, usage: null, toolCalls: [] })
    }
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
      // Every request below (each tool-loop step included) reserves budget first.
      const chatFn = meteredChat(ctx, userId, c, req => chat(cc, { ...req, timeoutMs: info.local ? 30_000 : 12_000 }))
      const caps = (c.capabilities ?? {}) as { tools?: boolean; json?: boolean }
      const canTools = info.tools && c.capabilityLevel === 'FULL' && caps.tools === true
      const canJson = c.capabilityLevel === 'FULL' && caps.json === true
      // Portfolio context (tools that read accounts, and the conversation history) only for authorised providers.
      const histFor = c.portfolioAccess ? hist : []
      const preparesOrder = /\b(?:buy|sell|long|short|enter|purchase|place|close|reduce|stop[- ]?loss|take[- ]?profit|protect|prepare|preview)\b/i.test(text)
        || /\b(?:put|allocate|invest)\b.{0,60}\b(?:bucks|dollars?|usd|usdt)\b/i.test(text) || /खरीद|बेच|बाय|सेल/.test(text)
      const toolDefs = TOOL_DEFS.filter(t => (ctx.research?.enabled || !['research_market', 'market_brief'].includes(t.name))
        && (c.portfolioAccess || MARKET_ONLY_TOOLS.includes(t.name))
        && (!publicResearch || MARKET_ONLY_TOOLS.includes(t.name))
        && (preparesOrder || !['prepare_trade', 'prepare_position_close', 'prepare_protection'].includes(t.name)))
      const notes = [...errors.length ? [errors.join('; ')] : [], ...c.portfolioAccess ? [] : [`${c.label} is not authorised for portfolio data; only public market data was shared with it`]]
      const fb = notes.length ? notes.join('. ') : null
      // Local models can use the compact research contract without receiving the full tool catalogue.
      if (caps.json && ctx.research?.enabled && (preferAi || publicResearch) && !preparesOrder && (info.local || !canTools)) {
        const classified = await chatFn({ model: c.model, json: true, jsonSchema: marketInterpretationSchema, temperature: 0, maxTokens: 96,
          messages: [{ role: 'system', content: marketInterpretationPrompt(marketContext) }, { role: 'user', content: text.slice(0, 750) }] })
        const intent = interpretMarketJson(classified.text)
        const meta = { engine: 'llm' as const, provider: c.provider, model: c.model, fallback: fb, usage: { ...classified.usage, calls: 1 }, toolCalls: [] }
        if (intent?.kind === 'research' || intent?.kind === 'brief') {
          const outcome = intent.kind === 'research'
            ? await runResearch(ctx.research, userId, resolveMarketTimeframe(text, intent.query, marketContext), marketContext)
            : await runBrief(ctx.research, userId, intent.query)
          return done({ ...meta, text: researchSummary(outcome), cards: outcome.card ? [outcome.card] : [] })
        }
        if (intent?.kind === 'clarify' && publicResearch) {
          return done({ ...meta, text: intent.question, cards: [{ kind: 'clarify', data: { question: intent.question } }] })
        }
      }
      if (canTools) {
        const r = await runAssistant({ chat: chatFn, model: c.model, history: histFor, user: text, exec: tools.exec, tools: toolDefs, maxTokens: c.maxTokensPerReply, maxSteps: 4 })
        if (publicResearch || r.cards.some(card => card.kind === 'market' || card.kind === 'market_brief')) {
          const verified = r.cards.find(card => card.kind === 'market' || card.kind === 'market_brief' || card.kind === 'clarify' || card.kind === 'info')
          if (verified) {
            const result = verified.kind === 'clarify' ? { question: String(verified.data.question) } : verified.kind === 'info' ? { error: String(verified.data.message) } : {}
            return done({ text: researchSummary({ result, card: verified }), cards: [verified], engine: 'llm', provider: c.provider, model: c.model, fallback: fb, usage: r.usage, toolCalls: r.toolCalls })
          }
          const grounded = await fallback()
          if (grounded) return done({ ...grounded, engine: 'deterministic', provider: c.provider, model: c.model, fallback: 'The model did not return verified CoinGecko data.', usage: r.usage, toolCalls: r.toolCalls })
        }
        return done({ text: r.text, cards: r.cards, engine: 'llm', provider: c.provider, model: c.model, fallback: fb, usage: r.usage, toolCalls: r.toolCalls })
      }
      if (publicResearch) {
        const grounded = await fallback()
        if (grounded) return done({ ...grounded, engine: 'deterministic', provider: null, model: null, fallback: 'The configured provider has not passed the tool-calling test.', usage: null, toolCalls: [] })
      }
      if (canJson) {
        const li = await llmIntent(chatFn, c.model, text)
        let intent = coerceIntent(li.raw)
        if (!preparesOrder && (intent.type === 'PREPARE_TRADE' || intent.type === 'PREPARE_CLOSE' || intent.type === 'PREPARE_PROTECT')) intent = { type: 'CLARIFY', question: 'What action would you like HELM to prepare?', options: [] }
        // Tool results are shown to the user only; nothing from the account is sent back to the model.
        const h = await handleIntent(ctx, userId, intent, (n, a) => tools.exec(n, a), tools)
        return done({ ...h, engine: 'llm', provider: c.provider, model: c.model, fallback: fb, usage: { ...li.usage, calls: 1 }, toolCalls: [] }, intent)
      }
      // LIMITED / UNTESTED model: it never drives actions. Structured commands use the no-LLM parser; otherwise answer only.
      const limitedWhy = c.capabilityLevel === 'UNTESTED' ? `${c.label} has not passed HELM's capability test yet` : `${c.label} failed the tool-calling/structured-intent probe`
      det = await fallback()
      if (det) return done({ text: det.text, cards: det.cards, engine: 'deterministic', provider: null, model: null, fallback: `${limitedWhy}: actions use the structured parser`, usage: null, toolCalls: [] }, det.intent)
      const r = await chatFn({ model: c.model, maxTokens: c.maxTokensPerReply, messages: [{ role: 'system', content: LIMITED_PROMPT }, ...histFor, { role: 'user', content: text }] })
      return done({ text: r.text.trim() || 'No answer.', cards: [], engine: 'llm', provider: c.provider, model: c.model, fallback: `${limitedWhy}: answer only, no actions${fb ? `. ${fb}` : ''}`, usage: { ...r.usage, calls: 1 }, toolCalls: [] })
    } catch (e) {
      const code = e instanceof AiError ? e.code : (e as { helm?: { code: string } }).helm?.code ?? 'ERROR'
      errors.push(`${c.label}: ${code}`)
      if (code === 'AUTH') await ctx.prisma.aiProviderConfig.update({ where: { id: c.id }, data: { status: 'INVALID_KEY', lastError: `AUTH: ${safeMsg(e, conn?.apiKey)}` } })
      if (!(e instanceof AiError) && !(e as { helm?: unknown }).helm) throw e
    }
  }
  // Every provider failed → deterministic fallback; never a guessed action.
  const msg = `AI unavailable (${errors.join('; ')}).`
  det = await fallback()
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
  if (c.keyOrigin && c.keyOrigin !== originOf(info.stt.url)) return null
  const apiKey = unseal(ctx.key, c.sealedKey as unknown as SealedSecret, aad(userId, c.id, c.keyOrigin))
  const inner = new HttpWhisperSTT({ url: info.stt.url, apiKey, model: info.stt.model, fetch: aiEgress(ctx) })
  return {
    id: `byok:${c.provider}:${info.stt.model}`,
    async transcribe(pcm, opts) {
      if (!(await reserveBudget(ctx.prisma, userId, c, 0))) throw new Error('Daily AI request limit reached')
      try { const t = await inner.transcribe(pcm, opts); return { ...t, provider: `byok:${c.provider}`, label: `${info.name} (your key)` } }
      catch (e) { await bumpUsage(ctx.prisma, userId, c.id, { inputTokens: 0, outputTokens: 0 }, true, 0); throw new Error(safeMsg(e, apiKey)) }
    },
  }
}

export const providerCatalog = (env: NodeJS.ProcessEnv = process.env) => PROVIDERS.map(p => ({ id: p.id, name: p.name, protocol: p.protocol, baseUrl: p.baseUrl, needsKey: p.needsKey, customUrl: p.customUrl, local: p.local, available: !p.local || allowLocal(env), suggestedModels: p.suggestedModels, tools: p.tools, stt: !!p.stt, keyHint: p.keyHint, docs: p.docs }))

