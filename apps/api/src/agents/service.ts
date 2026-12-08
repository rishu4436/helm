import type { Prisma, PrismaClient } from '@prisma/client'
import { z } from 'zod'
import {
  AgentPolicySchema, canTransition, describeRule, describeTree, initialTriggerState, summarisePolicy, validatePolicy,
  type AgentPolicy, type AgentStatus, type TriggerState,
} from '@helm/agent-engine'
import { toJsonSafe } from '@helm/portfolio'
import type { ProviderId } from '@helm/shared'
import type { AdapterFactory } from '../registry'
import { instrumentIdFor } from '../engine/market'
import { previewProtectExisting, previewTrade } from '../engine/trade'
import { audit } from '../audit'
import { isGuestEmail } from '../engine/provision-sim'
import { marketKey, isMdProvider } from './market-data'

export interface AgentCtx { prisma: PrismaClient; key: Buffer; adapters: AdapterFactory }
export const httpErr = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { statusCode: status, helm: { code, message, ...extra } })
export const MAX_AGENTS = 20, MAX_GUEST_AGENTS = 3
export const KILL_KEY = 'agents.killSwitch'

export interface AgentStateJson { trigger?: TriggerState; peakEquity?: number | null; lastTrace?: unknown; lastOutcome?: string; sim?: SimLedger; lastGapCheck?: number }
export interface SimLedger { cash: number; qty: number; entry: number | null; realizedPnl: number; trades: number }

export async function ownedAccount(prisma: PrismaClient, userId: string, accountId: string) {
  const a = await prisma.tradingAccount.findFirst({ where: { id: accountId, userId }, include: { connection: { select: { state: true, deletedAt: true, environment: true, provider: true } } } })
  if (!a || a.connection.deletedAt) throw httpErr(404, 'ACCOUNT_NOT_FOUND', 'Account not found')
  return a
}

export function productAllowed(accountType: string, product: 'spot' | 'perp') {
  if (accountType === 'futures_usdm') return product === 'perp'
  if (accountType === 'spot' || accountType === 'portfolio') return product === 'spot'
  if (accountType === 'brokerage') return false
  return true
}

/** Parse + validate a policy against the owner's real account. Throws 400 with every problem listed. */
export async function checkPolicy(prisma: PrismaClient, userId: string, raw: unknown) {
  const parsed = AgentPolicySchema.safeParse(raw)
  if (!parsed.success) throw httpErr(400, 'INVALID_POLICY', 'Agent configuration is invalid', { issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })).slice(0, 20) })
  const policy = parsed.data
  const acct = await ownedAccount(prisma, userId, policy.accountId)
  const v = validatePolicy(policy, { product: policy.instrument?.product ?? null, environment: acct.environment, canTrade: acct.environment === 'simulated' || acct.connection.state === 'CONNECTED' })
  if (policy.instrument) {
    if (!productAllowed(acct.accountType, policy.instrument.product)) v.errors.push(`${acct.alias} cannot trade ${policy.instrument.product}`)
    if (!isMdProvider(acct.provider)) v.errors.push(`Market monitoring is not available for ${acct.provider} (no public candle feed in HELM)`)
    policy.instrument.instrumentId = instrumentIdFor(acct.provider as ProviderId, acct.environment, policy.instrument.asset, policy.instrument.product)
  }
  if (policy.action?.kind === 'protect' && acct.accountType === 'spot') v.errors.push('Protective stops for existing positions need a perpetual account')
  v.ok = v.errors.length === 0
  const summary = summarisePolicy(policy, n => describeTree(n, describeRule))
  return { policy, check: v, account: acct, summary }
}

export function agentView(a: { id: string; name: string; category: string; mode: string; status: string; runState: string; accountId: string; marketKey: string | null; currentVersion: number; policy: unknown; state: unknown; nextRunAt: Date | null; lastEvaluatedAt: Date | null; lastSuccessAt: Date | null; lastError: string | null; triggerCount: number; createdAt: Date; updatedAt: Date; activatedAt: Date | null }, extra: Record<string, unknown> = {}) {
  const p = a.policy as AgentPolicy
  const st = (a.state ?? {}) as AgentStateJson
  return {
    id: a.id, name: a.name, category: a.category, mode: a.mode, status: a.status, runState: a.runState, accountId: a.accountId,
    instrument: p.instrument ? `${p.instrument.asset} ${p.instrument.product}` : null, instrumentId: p.instrument?.instrumentId ?? null, marketKey: a.marketKey,
    strategy: p.strategy.template?.id ?? 'custom', timeframe: p.strategy.timeframe, condition: describeTree(p.strategy.root, describeRule),
    version: a.currentVersion, triggerCount: a.triggerCount, maxTriggers: p.monitoring.maxTriggers,
    lastEvaluatedAt: a.lastEvaluatedAt, lastSuccessAt: a.lastSuccessAt, nextRunAt: a.status === 'ACTIVE' ? a.nextRunAt : null, lastError: a.lastError,
    lastOutcome: st.lastOutcome ?? null, lastTrace: st.lastTrace ?? null, sim: a.mode === 'simulation' ? st.sim ?? null : undefined,
    createdAt: a.createdAt, updatedAt: a.updatedAt, activatedAt: a.activatedAt, ...extra,
  }
}

export async function decision(prisma: PrismaClient, a: { id: string; userId: string; currentVersion: number }, kind: string, message: string, detail: Record<string, unknown> = {}, severity = 'info') {
  await prisma.agentDecision.create({ data: { agentId: a.id, userId: a.userId, version: a.currentVersion, kind, severity, message: message.slice(0, 500), detail: toJsonSafe(detail) as Prisma.InputJsonValue } })
}

export async function createAgent(ctx: AgentCtx, userId: string, body: { name: string; policy?: unknown }) {
  const { prisma } = ctx
  const name = z.string().trim().min(1).max(60).parse(body.name)
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } })
  const cap = isGuestEmail(user.email) ? MAX_GUEST_AGENTS : MAX_AGENTS
  const count = await prisma.agent.count({ where: { userId, status: { not: 'ARCHIVED' } } })
  if (count >= cap) throw httpErr(429, 'AGENT_QUOTA', `You can keep up to ${cap} agents (archive one first)`)
  const { policy, check, account, summary } = await checkPolicy(prisma, userId, body.policy)
  if (!check.ok) throw httpErr(400, 'INVALID_POLICY', check.errors[0]!, { errors: check.errors, warnings: check.warnings })
  const mk = policy.instrument && isMdProvider(account.provider) ? marketKey({ provider: account.provider, product: policy.instrument.product, asset: policy.instrument.asset }) : null
  const a = await prisma.agent.create({ data: {
    userId, name, category: policy.category, mode: policy.mode, accountId: policy.accountId, marketKey: mk, policy: policy as unknown as Prisma.InputJsonValue,
    state: { trigger: initialTriggerState(policy.monitoring) } as unknown as Prisma.InputJsonValue,
    versions: { create: { userId, version: 1, policy: policy as unknown as Prisma.InputJsonValue, summary, warnings: check.warnings } },
  } })
  await decision(prisma, a, 'CREATED', `Draft created (version 1)`, { summary, warnings: check.warnings })
  await audit(prisma, { userId, actor: 'user', action: 'agent.created', subject: a.id, detail: { category: policy.category, mode: policy.mode } })
  return { agent: agentView(a), summary, warnings: check.warnings, requiredBars: check.requiredBars }
}

export async function getOwned(prisma: PrismaClient, userId: string, id: string) {
  const a = await prisma.agent.findFirst({ where: { id, userId } })
  if (!a) throw httpErr(404, 'AGENT_NOT_FOUND', 'Agent not found')
  return a
}

async function setStatus(ctx: AgentCtx, userId: string, id: string, to: AgentStatus, kind: string, msg: string, extra: Prisma.AgentUpdateInput = {}) {
  const a = await getOwned(ctx.prisma, userId, id)
  if (!canTransition(a.status as AgentStatus, to)) throw httpErr(409, 'INVALID_TRANSITION', `Cannot change an agent from ${a.status} to ${to}`)
  const u = await ctx.prisma.agent.update({ where: { id }, data: { status: to, ...(to !== 'ACTIVE' ? { runState: 'IDLE', leaseOwner: null, leaseUntil: null } : {}), ...extra } })
  await decision(ctx.prisma, u, kind, msg)
  // An archived/disabled agent's open opportunities are withdrawn (they stay in history as EXPIRED).
  if (to === 'ARCHIVED' || to === 'DISABLED') await ctx.prisma.agentProposal.updateMany({ where: { agentId: id, userId, status: { in: ['OPEN', 'REVIEWING', 'BLOCKED'] } }, data: { status: 'EXPIRED' } })
  await audit(ctx.prisma, { userId, actor: 'user', action: `agent.${kind.toLowerCase()}`, subject: id, detail: {} })
  return agentView(u)
}

/** The user approves the exact version they reviewed. Activation never authorises an exchange order. */
export async function activateAgent(ctx: AgentCtx, userId: string, id: string, body: unknown) {
  const b = z.object({ approve: z.literal(true), version: z.number().int().min(1) }).parse(body)
  const a = await getOwned(ctx.prisma, userId, id)
  if (b.version !== a.currentVersion) throw httpErr(409, 'VERSION_MISMATCH', `Review version ${a.currentVersion} before activating`)
  const { check } = await checkPolicy(ctx.prisma, userId, a.policy)
  if (!check.ok) throw httpErr(400, 'INVALID_POLICY', check.errors[0]!, { errors: check.errors })
  const kill = await killSwitch(ctx.prisma)
  const p = a.policy as AgentPolicy
  const start = p.monitoring.startAt ? new Date(p.monitoring.startAt) : new Date()
  await ctx.prisma.agentPolicyVersion.updateMany({ where: { agentId: id, version: a.currentVersion, approvedAt: null }, data: { approvedAt: new Date() } })
  const st = (a.state ?? {}) as AgentStateJson
  const v = await setStatus(ctx, userId, id, 'ACTIVE', 'ACTIVATED', `Monitoring activated (version ${a.currentVersion}). No exchange order is authorised by activation.`, {
    nextRunAt: start, runState: 'WAITING', activatedAt: new Date(), attempts: 0, lastError: null,
    // A fresh approval starts monitoring now: no retrospective "gap" from before activation.
    lastSuccessAt: null, state: { ...st, trigger: st.trigger ?? initialTriggerState(p.monitoring) } as unknown as Prisma.InputJsonValue,
  })
  return { agent: v, killSwitch: kill.on ? kill : null }
}

export const pauseAgent = (ctx: AgentCtx, userId: string, id: string) => setStatus(ctx, userId, id, 'PAUSED', 'PAUSED', 'Paused: no new evaluations or proposals. Existing exchange orders and protective stops were NOT changed.')
export async function resumeAgent(ctx: AgentCtx, userId: string, id: string) {
  const a = await getOwned(ctx.prisma, userId, id)
  const ver = await ctx.prisma.agentPolicyVersion.findUnique({ where: { agentId_version: { agentId: id, version: a.currentVersion } } })
  if (!ver?.approvedAt) throw httpErr(409, 'NEEDS_APPROVAL', `Version ${a.currentVersion} has not been approved; review and activate it`)
  return setStatus(ctx, userId, id, 'ACTIVE', 'RESUMED', 'Resumed monitoring', { nextRunAt: new Date(), runState: 'WAITING', attempts: 0 })
}
export const disableAgent = (ctx: AgentCtx, userId: string, id: string) => setStatus(ctx, userId, id, 'DISABLED', 'DISABLED', 'Disabled. Existing exchange orders and protective stops were NOT changed.')
export const archiveAgent = (ctx: AgentCtx, userId: string, id: string) => setStatus(ctx, userId, id, 'ARCHIVED', 'ARCHIVED', 'Archived. History kept. Existing exchange orders were NOT changed.', { archivedAt: new Date() })

/** Editing creates a new (unapproved) version; an active agent is paused until the user approves the new version. */
export async function editAgent(ctx: AgentCtx, userId: string, id: string, body: { name?: string; policy?: unknown }) {
  const a = await getOwned(ctx.prisma, userId, id)
  if (a.status === 'ARCHIVED') throw httpErr(409, 'ARCHIVED', 'Archived agents cannot be edited (duplicate it instead)')
  const { policy, check, account, summary } = await checkPolicy(ctx.prisma, userId, body.policy)
  if (!check.ok) throw httpErr(400, 'INVALID_POLICY', check.errors[0]!, { errors: check.errors, warnings: check.warnings })
  const version = a.currentVersion + 1
  const mk = policy.instrument && isMdProvider(account.provider) ? marketKey({ provider: account.provider, product: policy.instrument.product, asset: policy.instrument.asset }) : null
  const wasActive = a.status === 'ACTIVE'
  const u = await ctx.prisma.$transaction(async tx => {
    await tx.agentPolicyVersion.create({ data: { agentId: id, userId, version, policy: policy as unknown as Prisma.InputJsonValue, summary, warnings: check.warnings } })
    return tx.agent.update({ where: { id }, data: {
      name: body.name ? z.string().trim().min(1).max(60).parse(body.name) : undefined, category: policy.category, mode: policy.mode, accountId: policy.accountId, marketKey: mk,
      policy: policy as unknown as Prisma.InputJsonValue, currentVersion: version,
      state: { ...((a.state ?? {}) as object), trigger: initialTriggerState(policy.monitoring) } as unknown as Prisma.InputJsonValue,
      ...(wasActive ? { status: 'PAUSED', runState: 'IDLE', leaseOwner: null, leaseUntil: null } : {}),
    } })
  })
  await decision(ctx.prisma, u, 'EDITED', `Version ${version} created${wasActive ? '; agent paused until you approve it' : ''}. Open proposals from earlier versions stay as they are.`, { summary, warnings: check.warnings })
  await audit(ctx.prisma, { userId, actor: 'user', action: 'agent.edited', subject: id, detail: { version } })
  return { agent: agentView(u), summary, warnings: check.warnings, needsApproval: true }
}

export async function duplicateAgent(ctx: AgentCtx, userId: string, id: string) {
  const a = await getOwned(ctx.prisma, userId, id)
  return createAgent(ctx, userId, { name: `${a.name} (copy)`.slice(0, 60), policy: a.policy })
}

/** User-level "disable all monitoring": pauses every active agent of THIS user only. Never touches exchange orders. */
export async function pauseAll(ctx: AgentCtx, userId: string) {
  const r = await ctx.prisma.agent.updateMany({ where: { userId, status: 'ACTIVE' }, data: { status: 'PAUSED', runState: 'IDLE', leaseOwner: null, leaseUntil: null } })
  await audit(ctx.prisma, { userId, actor: 'user', action: 'agent.pause_all', detail: { count: r.count } })
  return { paused: r.count, note: 'Existing exchange orders and protective stops were not changed.' }
}

export async function killSwitch(prisma: PrismaClient): Promise<{ on: boolean; reason?: string; at?: string }> {
  if (process.env.HELM_AGENT_KILL_SWITCH === 'true') return { on: true, reason: 'HELM_AGENT_KILL_SWITCH environment flag' }
  const r = await prisma.systemControl.findUnique({ where: { key: KILL_KEY } })
  const v = (r?.value ?? {}) as { on?: boolean; reason?: string; at?: string }
  return { on: !!v.on, reason: v.reason, at: v.at }
}

// ---------------- proposals ----------------

export interface StoredTicket { kind: string; accountId: string; instrumentId: string; side: 'BUY' | 'SELL'; notional?: string | null; quantity?: string | null; fraction?: string | null; leverage?: string | null; stopOffsetPercent?: string | null; reduceOnly?: boolean }

/** Fresh executable preview through the existing HELM engines (Vision estimate + Shield). */
export async function freshPreview(ctx: AgentCtx, userId: string, t: StoredTicket, agentProposalId: string | null = null, deviceId: string | null = null) {
  if (t.kind === 'protect') return previewProtectExisting(ctx, userId, { accountId: t.accountId, instrumentId: t.instrumentId, stopOffsetPercent: t.stopOffsetPercent ?? '3', agentProposalId }, deviceId)
  return previewTrade(ctx, userId, { accountId: t.accountId, instrumentId: t.instrumentId, side: t.side, type: 'MARKET', notional: t.notional ?? null, quantity: t.quantity ?? null, fraction: t.fraction ?? null, leverage: t.leverage ?? null, stopOffsetPercent: t.stopOffsetPercent ?? null, reduceOnly: t.reduceOnly ?? false, agentProposalId }, deviceId)
}

export function proposalView(p: { id: string; agentId: string; status: string; kind: string; mode: string; accountId: string; instrumentId: string | null; side: string | null; notionalUsd: unknown; quantity: unknown; leverage: unknown; stopLossPct: unknown; takeProfitPct: unknown; triggerPrice: unknown; marketDataAt: Date | null; snapshot: unknown; expiresAt: Date; orderProposalId: string | null; orderId: string | null; result: unknown; createdAt: Date; respondedAt: Date | null; version: number }, agentName?: string) {
  const s = (p.snapshot ?? {}) as Record<string, unknown>
  const str = (x: unknown) => (x === null || x === undefined ? null : String(x))
  return {
    id: p.id, agentId: p.agentId, agentName: agentName ?? null, agentVersion: p.version, status: p.expiresAt < new Date() && ['OPEN', 'REVIEWING'].includes(p.status) ? 'EXPIRED' : p.status, kind: p.kind, mode: p.mode,
    accountId: p.accountId, instrumentId: p.instrumentId, side: p.side, notionalUsd: str(p.notionalUsd), quantity: str(p.quantity), leverage: str(p.leverage), stopLossPct: str(p.stopLossPct), takeProfitPct: str(p.takeProfitPct),
    triggerPrice: str(p.triggerPrice), marketDataAt: p.marketDataAt, expiresAt: p.expiresAt, createdAt: p.createdAt, respondedAt: p.respondedAt,
    trigger: s.trigger ?? null, estimate: s.preview ?? null, risk: s.risk ?? null, account: s.account ?? null, agentFindings: s.agentFindings ?? [], label: s.label ?? null, notes: s.notes ?? [],
    orderProposalId: p.orderProposalId, orderId: p.orderId, result: p.result ?? null,
    disclaimer: 'Opportunity prepared by your agent. No order has been placed. Reviewing builds a fresh preview; you must confirm it.',
  }
}

const DRIFT_PCT = 2

/** Review = fresh market + account data → new single-use preview/confirmation token. Old tokens are never reused. */
export async function reviewProposal(ctx: AgentCtx, userId: string, id: string, deviceId: string | null = null) {
  const { prisma } = ctx
  const p = await prisma.agentProposal.findFirst({ where: { id, userId }, include: { agent: { select: { name: true, policy: true, status: true } } } })
  if (!p) throw httpErr(404, 'NOT_FOUND', 'Proposal not found')
  if (!['OPEN', 'REVIEWING'].includes(p.status)) throw httpErr(409, 'PROPOSAL_CLOSED', `This proposal is ${p.status}`)
  if (p.expiresAt <= new Date()) { await prisma.agentProposal.update({ where: { id }, data: { status: 'EXPIRED' } }); throw httpErr(410, 'PROPOSAL_EXPIRED', 'This opportunity expired. HELM will not execute stale proposals.') }
  const pol = p.agent.policy as AgentPolicy
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0)
  const execToday = await prisma.agentProposal.count({ where: { agentId: p.agentId, OR: [{ status: 'EXECUTED', respondedAt: { gte: dayStart } }, { status: 'EXECUTING' }] } })
  if (execToday >= pol.limits.maxDailyOrders) throw httpErr(429, 'AGENT_DAILY_ORDERS', `This agent reached its limit of ${pol.limits.maxDailyOrders} authorised orders today`)
  const ticket = (p.snapshot as unknown as { ticket: StoredTicket }).ticket
  const pv = await freshPreview(ctx, userId, ticket, id, deviceId)
  const est = (pv.preview as { estimatedPrice?: string | null }).estimatedPrice
  const trig = p.triggerPrice ? Number(p.triggerPrice) : null
  const drift = est && trig ? (Math.abs(Number(est) - trig) / trig) * 100 : null
  const material = drift !== null && drift > DRIFT_PCT
  // ONE executable preview per opportunity: under a row lock, every earlier preview of this opportunity (and its
  // confirmation token) is superseded atomically and the opportunity points at the new one only.
  const ok = await prisma.$transaction(async tx => {
    const [cur] = await tx.$queryRaw<Array<{ status: string; orderProposalId: string | null }>>`SELECT status, "orderProposalId" FROM "AgentProposal" WHERE id = ${id} FOR UPDATE`
    if (!cur || !['OPEN', 'REVIEWING'].includes(cur.status)) { await tx.orderProposal.updateMany({ where: { id: pv.proposalId }, data: { status: 'SUPERSEDED' } }); return cur?.status ?? 'GONE' }
    await tx.orderProposal.updateMany({ where: { OR: [{ agentProposalId: id }, ...(cur.orderProposalId ? [{ id: cur.orderProposalId }] : [])], id: { not: pv.proposalId }, status: { in: ['OPEN', 'BLOCKED'] } }, data: { status: 'SUPERSEDED' } })
    // A concurrent review that committed first may have superseded OUR preview before we got the lock: the last
    // committer wins, so re-open ours (its token has not been returned to anyone yet). Exactly one stays OPEN.
    await tx.orderProposal.updateMany({ where: { id: pv.proposalId, status: 'SUPERSEDED', usedAt: null }, data: { status: 'OPEN' } })
    await tx.agentProposal.update({ where: { id }, data: { status: 'REVIEWING', orderProposalId: pv.proposalId } })
    return true
  })
  if (ok !== true) throw httpErr(409, 'PROPOSAL_CLOSED', `This proposal is ${ok}`)
  await decision(prisma, { id: p.agentId, userId, currentVersion: p.version }, 'USER_REVIEW', `Fresh preview generated for proposal ${id}${material ? ` — price moved ${drift!.toFixed(2)}% since the trigger` : ''}`, { proposalId: id, orderProposalId: pv.proposalId, verdict: (pv.risk as { verdict?: string }).verdict, driftPct: drift })
  return {
    proposal: proposalView(p, p.agent.name),
    preview: pv,
    freshness: { triggerPrice: trig, currentEstimate: est ?? null, driftPct: drift, materialChange: material, message: material ? `The original opportunity is no longer current: price moved ${drift!.toFixed(2)}% since the trigger. Review the new numbers carefully.` : 'Fresh preview built from current market and account data.' },
    agentStatus: p.agent.status,
  }
}

export async function dismissProposal(ctx: AgentCtx, userId: string, id: string) {
  const p = await ctx.prisma.agentProposal.findFirst({ where: { id, userId } })
  if (!p) throw httpErr(404, 'NOT_FOUND', 'Proposal not found')
  if (!['OPEN', 'REVIEWING', 'BLOCKED'].includes(p.status)) throw httpErr(409, 'PROPOSAL_CLOSED', `This proposal is ${p.status}`)
  const u = await ctx.prisma.agentProposal.update({ where: { id }, data: { status: 'DISMISSED', respondedAt: new Date() } })
  await ctx.prisma.orderProposal.updateMany({ where: { OR: [{ agentProposalId: id }, ...(p.orderProposalId ? [{ id: p.orderProposalId }] : [])], status: 'OPEN' }, data: { status: 'SUPERSEDED' } })
  await decision(ctx.prisma, { id: p.agentId, userId, currentVersion: p.version }, 'USER_DISMISSED', `Proposal ${id} dismissed. No order placed.`, { proposalId: id })
  await ctx.prisma.agent.updateMany({ where: { id: p.agentId, runState: 'AWAITING_APPROVAL' }, data: { runState: 'WAITING' } })
  return proposalView(u)
}

/**
 * Called after the trusted /v1/trade/confirm path succeeded for a preview that came from an agent review.
 * Links the exchange-verified receipt back to the agent's history. Never submits anything itself.
 */
export async function linkExecution(prisma: PrismaClient, userId: string, orderProposalId: string, r: { receipt: Record<string, unknown> }) {
  const p = await prisma.agentProposal.findFirst({ where: { userId, orderProposalId } })
  if (!p) return null
  const rc = r.receipt
  const status = String(rc.status)
  const failed = ['REJECTED', 'CANCELED', 'EXPIRED'].includes(status)
  const result = { orderStatus: status, filledQuantity: rc.filledQuantity, avgFillPrice: rc.avgFillPrice, environmentLabel: rc.environmentLabel, protection: (rc.protection as { state?: string } | null)?.state ?? null, fillTruth: rc.fillTruth, at: new Date().toISOString() }
  await prisma.agentProposal.update({ where: { id: p.id }, data: { status: failed ? 'FAILED' : 'EXECUTED', orderId: String(rc.orderId), result: toJsonSafe(result) as Prisma.InputJsonValue, respondedAt: new Date() } })
  await decision(prisma, { id: p.agentId, userId, currentVersion: p.version }, 'EXECUTION_RESULT', `User confirmed; order ${status}${result.protection ? `, protection ${result.protection}` : ''} (${rc.environmentLabel ?? ''})`, { proposalId: p.id, orderId: rc.orderId, ...result }, failed ? 'warning' : 'notice')
  await prisma.agent.updateMany({ where: { id: p.agentId, runState: 'AWAITING_APPROVAL' }, data: { runState: 'WAITING' } })
  return p.id
}
