import type { FastifyPluginAsync } from 'fastify'
import type { Prisma } from '@prisma/client'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { TEMPLATES, TIMEFRAMES, TF_MS, backtestCsv, buildFromTemplate, runBacktest, runReplay, AgentPolicySchema, StrategySchema, type Timeframe } from '@helm/agent-engine'
import { toJsonSafe } from '@helm/portfolio'
import { simInstruments } from '@helm/connectors'
import { requireUser, requireUserOrDevice } from '../auth'
import { audit } from '../audit'
import type { AppCtx } from '../app'
import { listAccounts } from '../engine/accounts'
import { isMdProvider } from '../agents/market-data'
import { startTelegramLink, telegramConfigured } from '../agents/notify'
import {
  KILL_KEY, activateAgent, agentView, archiveAgent, checkPolicy, createAgent, disableAgent, dismissProposal, duplicateAgent, editAgent, getOwned, httpErr,
  pauseAgent, pauseAll, proposalView, resumeAgent, reviewProposal,
} from '../agents/service'
import { workerHealth } from '../agents/worker'

const Body = z.object({ name: z.string().min(1).max(60), policy: z.unknown() })
const lim = (q: unknown, d = 50, max = 200) => Math.min(Math.max(Number(q) || d, 1), max)

export const agentRoutes = (ctx: AppCtx): FastifyPluginAsync => async app => {
  const { prisma } = ctx
  const any = requireUserOrDevice(prisma)
  const user = requireUser(prisma)
  const actx = { prisma, key: ctx.key, adapters: ctx.adapters }
  const send = (v: unknown) => toJsonSafe(v)

  // ---- templates & validation ----
  app.get('/v1/agents/templates', async () => ({ templates: TEMPLATES.map(({ build: _b, ...t }) => t), timeframes: TIMEFRAMES }))
  app.post('/v1/agents/strategy-from-template', { preHandler: any }, async req => {
    const b = z.object({ templateId: z.string().max(40), params: z.record(z.string(), z.union([z.number(), z.string()])).default({}) }).parse(req.body)
    try { return { strategy: buildFromTemplate(b.templateId, b.params) } } catch (e) { throw httpErr(400, 'INVALID_TEMPLATE', (e as Error).message) }
  })
  // Try HELM Basic: run a strategy on the deterministic, clearly-labelled REPLAY series (no exchange, no account, no LLM).
  app.post('/v1/agents/replay', { preHandler: any, config: ctx.rl(30) }, async req => {
    const b = z.object({ strategy: StrategySchema, monitoring: z.record(z.string(), z.unknown()).default({}), mode: z.enum(['monitor', 'advisory', 'approval', 'simulation']).default('monitor') }).parse(req.body)
    const mon = (AgentPolicySchema as unknown as { shape: { monitoring: { parse(x: unknown): unknown } } }).shape.monitoring.parse({ cooldownSec: 0, ...b.monitoring })
    if (b.strategy.timeframe !== '1m') b.strategy.timeframe = '1m'
    return runReplay(b.strategy, mon as never, { canPropose: b.mode === 'approval' || b.mode === 'simulation' })
  })
  app.post('/v1/agents/validate', { preHandler: user, config: ctx.rl(60) }, async req => {
    const b = z.object({ policy: z.unknown() }).parse(req.body)
    try {
      const r = await checkPolicy(prisma, req.userId!, b.policy)
      return send({ ok: r.check.ok, errors: r.check.errors, warnings: r.check.warnings, summary: r.summary, requiredBars: r.check.requiredBars, policy: r.policy })
    } catch (e) { const h = (e as { helm?: Record<string, unknown> }).helm; if (h) return send({ ok: false, errors: [h.message], issues: h.issues ?? [], warnings: [] }); throw e }
  })

  // ---- instruments (from the connected venue; never a hardcoded asset list) ----
  app.get<{ Querystring: { accountId: string; q?: string; product?: string } }>('/v1/agents/instruments', { preHandler: user, config: ctx.rl(30) }, async req => {
    const accts = await listAccounts(prisma, ctx.key, ctx.adapters, req.userId!)
    const la = accts.find(a => a.account.id === req.query.accountId)
    if (!la) throw httpErr(404, 'ACCOUNT_NOT_FOUND', 'Account not found')
    const product = req.query.product === 'perp' ? 'perp' : 'spot'
    const q = (req.query.q ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)
    let list: Array<{ id: string; base: string; quote: string; product: string; status: string }> = []
    try {
      const raw = la.account.environment === 'simulated' ? simInstruments(la.account.provider as 'binance') : await la.adapter.getInstruments(product)
      list = raw.filter(i => i.product === product && (i.quote === 'USDT') && i.status === 'trading' && (!q || i.base.startsWith(q))).slice(0, 60).map(i => ({ id: i.id, base: i.base, quote: i.quote, product: i.product, status: i.status }))
    } catch (e) { throw httpErr(502, 'VENUE_UNAVAILABLE', `Could not load instruments from ${la.account.provider}: ${(e as { code?: string }).code ?? 'error'}`) }
    return { accountId: la.account.id, provider: la.account.provider, product, marketData: isMdProvider(la.account.provider), instruments: list }
  })

  // ---- dashboard ----
  app.get('/v1/agents', { preHandler: any }, async req => {
    const userId = req.userId!
    const agents = await prisma.agent.findMany({ where: { userId, status: { not: 'ARCHIVED' } }, orderBy: { createdAt: 'desc' }, take: 100 })
    const since = new Date(Date.now() - 24 * 3600_000)
    const [open, recentDecisions, failed, health, archived] = await Promise.all([
      prisma.agentProposal.findMany({ where: { userId, status: { in: ['OPEN', 'REVIEWING'] }, expiresAt: { gt: new Date() } }, select: { agentId: true } }),
      prisma.agentDecision.findMany({ where: { userId, kind: { notIn: ['NOTIFIED'] } }, orderBy: { at: 'desc' }, take: 15, include: { agent: { select: { name: true } } } }),
      prisma.agentDecision.count({ where: { userId, kind: { in: ['EVALUATION_FAILED', 'ERROR', 'PROPOSAL_FAILED'] }, at: { gt: since } } }),
      workerHealth(prisma),
      prisma.agent.count({ where: { userId, status: 'ARCHIVED' } }),
    ])
    const proposals24 = await prisma.agentProposal.count({ where: { userId, createdAt: { gt: since } } })
    const recentByAgent = new Map<string, unknown[]>()
    for (const d of recentDecisions) { const l = recentByAgent.get(d.agentId) ?? []; if (l.length < 3) l.push({ kind: d.kind, message: d.message, at: d.at }); recentByAgent.set(d.agentId, l) }
    const awaiting = new Set(open.map(o => o.agentId))
    const count = (s: string) => agents.filter(a => a.status === s).length
    return send({
      dashboard: {
        total: agents.length, active: count('ACTIVE'), paused: count('PAUSED'), expired: count('EXPIRED'), draft: count('DRAFT'), completed: count('COMPLETED'), error: count('ERROR'), archived,
        triggered: agents.filter(a => a.triggerCount > 0).length, awaitingReview: awaiting.size, openProposals: open.length, proposals24h: proposals24, failedEvaluations24h: failed,
        latestEvaluation: agents.reduce<Date | null>((m, a) => (a.lastEvaluatedAt && (!m || a.lastEvaluatedAt > m) ? a.lastEvaluatedAt : m), null),
        monitoring: health.status, worker: health,
      },
      agents: agents.map(a => agentView(a, { awaitingReview: awaiting.has(a.id), recent: recentByAgent.get(a.id) ?? [] })),
      recentDecisions: recentDecisions.map(d => ({ agentId: d.agentId, agentName: d.agent.name, kind: d.kind, severity: d.severity, message: d.message, at: d.at })),
    })
  })

  /** Compact view for the G2 glasses (≤ a few lines). */
  app.get('/v1/agents/summary', { preHandler: any }, async req => {
    const userId = req.userId!
    const [agents, props, health, risk] = await Promise.all([
      prisma.agent.findMany({ where: { userId, status: { in: ['ACTIVE', 'PAUSED', 'ERROR', 'COMPLETED'] } }, orderBy: { updatedAt: 'desc' }, take: 20 }),
      prisma.agentProposal.findMany({ where: { userId, status: { in: ['OPEN', 'REVIEWING', 'BLOCKED'] }, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, take: 5, include: { agent: { select: { name: true } } } }),
      workerHealth(prisma),
      prisma.agentDecision.findMany({ where: { userId, severity: { in: ['warning', 'critical'] }, at: { gt: new Date(Date.now() - 24 * 3600_000) } }, orderBy: { at: 'desc' }, take: 3, include: { agent: { select: { name: true } } } }),
    ])
    const accts = await prisma.tradingAccount.findMany({ where: { userId }, select: { id: true, alias: true } })
    const alias = (id: string) => accts.find(a => a.id === id)?.alias ?? 'account'
    return send({
      active: agents.filter(a => a.status === 'ACTIVE').length, paused: agents.filter(a => a.status === 'PAUSED').length,
      monitoring: health.status, workerAgeSec: health.workers[0]?.ageSec ?? null,
      awaitingReview: props.filter(p => p.status !== 'BLOCKED').length,
      proposals: props.map(p => ({ id: p.id, agentName: p.agent.name, status: p.status, side: p.side, notionalUsd: p.notionalUsd?.toString() ?? null, instrumentId: p.instrumentId, account: alias(p.accountId), createdAt: p.createdAt, expiresAt: p.expiresAt })),
      agents: agents.slice(0, 8).map(a => ({ id: a.id, name: a.name, status: a.status, runState: a.runState, lastOutcome: ((a.state ?? {}) as { lastOutcome?: string }).lastOutcome ?? null, lastEvaluatedAt: a.lastEvaluatedAt })),
      riskEvents: risk.map(d => ({ agentName: d.agent.name, kind: d.kind, message: d.message.slice(0, 120), at: d.at })),
    })
  })

  app.post('/v1/agents', { preHandler: user, config: ctx.rl(20) }, async (req, reply) => { const r = await createAgent(actx, req.userId!, Body.parse(req.body)); return reply.code(201).send(send(r)) })
  app.post('/v1/agents/pause-all', { preHandler: any, config: ctx.rl(10) }, async req => pauseAll(actx, req.userId!))

  app.get<{ Params: { id: string } }>('/v1/agents/:id', { preHandler: any }, async req => {
    const a = await getOwned(prisma, req.userId!, req.params.id)
    const [versions, decisions, proposals, sim, evals] = await Promise.all([
      prisma.agentPolicyVersion.findMany({ where: { agentId: a.id }, orderBy: { version: 'desc' }, take: 20 }),
      prisma.agentDecision.findMany({ where: { agentId: a.id }, orderBy: { at: 'desc' }, take: 50 }),
      prisma.agentProposal.findMany({ where: { agentId: a.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.agentSimTrade.findMany({ where: { agentId: a.id }, orderBy: { at: 'desc' }, take: 50 }),
      prisma.agentEvaluation.count({ where: { agentId: a.id } }),
    ])
    return send({ agent: agentView(a), policy: a.policy, versions: versions.map(v => ({ version: v.version, summary: v.summary, warnings: v.warnings, createdAt: v.createdAt, approvedAt: v.approvedAt, policy: v.policy })), decisions, proposals: proposals.map(p => proposalView(p, a.name)), simTrades: sim.map(t => ({ ...t, label: 'SIMULATED' })), evaluationsStored: evals })
  })
  app.put<{ Params: { id: string } }>('/v1/agents/:id', { preHandler: user, config: ctx.rl(20) }, async req => send(await editAgent(actx, req.userId!, req.params.id, z.object({ name: z.string().max(60).optional(), policy: z.unknown() }).parse(req.body))))
  app.post<{ Params: { id: string } }>('/v1/agents/:id/activate', { preHandler: user, config: ctx.rl(20) }, async req => send(await activateAgent(actx, req.userId!, req.params.id, req.body)))
  app.post<{ Params: { id: string } }>('/v1/agents/:id/pause', { preHandler: any, config: ctx.rl(30) }, async req => send({ agent: await pauseAgent(actx, req.userId!, req.params.id) }))
  app.post<{ Params: { id: string } }>('/v1/agents/:id/resume', { preHandler: any, config: ctx.rl(30) }, async req => send({ agent: await resumeAgent(actx, req.userId!, req.params.id) }))
  app.post<{ Params: { id: string } }>('/v1/agents/:id/disable', { preHandler: user, config: ctx.rl(30) }, async req => send({ agent: await disableAgent(actx, req.userId!, req.params.id) }))
  app.post<{ Params: { id: string } }>('/v1/agents/:id/archive', { preHandler: user, config: ctx.rl(30) }, async req => send({ agent: await archiveAgent(actx, req.userId!, req.params.id) }))
  app.post<{ Params: { id: string } }>('/v1/agents/:id/duplicate', { preHandler: user, config: ctx.rl(20) }, async (req, reply) => reply.code(201).send(send(await duplicateAgent(actx, req.userId!, req.params.id))))
  app.get<{ Params: { id: string }; Querystring: { limit?: string; kind?: string } }>('/v1/agents/:id/decisions', { preHandler: any }, async req => {
    await getOwned(prisma, req.userId!, req.params.id)
    return send({ decisions: await prisma.agentDecision.findMany({ where: { agentId: req.params.id, userId: req.userId!, ...(req.query.kind ? { kind: req.query.kind } : {}) }, orderBy: { at: 'desc' }, take: lim(req.query.limit) }) })
  })
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/v1/agents/:id/evaluations', { preHandler: any }, async req => {
    await getOwned(prisma, req.userId!, req.params.id)
    return send({ evaluations: await prisma.agentEvaluation.findMany({ where: { agentId: req.params.id, userId: req.userId! }, orderBy: { at: 'desc' }, take: lim(req.query.limit, 50, 500) }), retention: 'Evaluations are kept 3 days (max 500 per agent); decisions are kept.' })
  })
  app.get<{ Params: { id: string } }>('/v1/agents/:id/triggers', { preHandler: any }, async req => {
    await getOwned(prisma, req.userId!, req.params.id)
    return send({ triggers: await prisma.agentTrigger.findMany({ where: { agentId: req.params.id, userId: req.userId! }, orderBy: { at: 'desc' }, take: 50 }) })
  })

  // ---- proposals ----
  app.get<{ Querystring: { status?: string } }>('/v1/agent-proposals', { preHandler: any }, async req => {
    const rows = await prisma.agentProposal.findMany({ where: { userId: req.userId!, ...(req.query.status ? { status: { in: req.query.status.split(',').slice(0, 8) } } : {}) }, orderBy: { createdAt: 'desc' }, take: 50, include: { agent: { select: { name: true } } } })
    return send({ proposals: rows.map(p => proposalView(p, p.agent.name)) })
  })
  app.get<{ Params: { id: string } }>('/v1/agent-proposals/:id', { preHandler: any }, async req => {
    const p = await prisma.agentProposal.findFirst({ where: { id: req.params.id, userId: req.userId! }, include: { agent: { select: { name: true } } } })
    if (!p) throw httpErr(404, 'NOT_FOUND', 'Proposal not found')
    return send({ proposal: proposalView(p, p.agent.name) })
  })
  app.post<{ Params: { id: string } }>('/v1/agent-proposals/:id/review', { preHandler: any, config: ctx.rl(30) }, async req => {
    const r = await reviewProposal(actx, req.userId!, req.params.id, req.deviceId)
    await audit(prisma, { userId: req.userId, actor: req.deviceId ? 'device' : 'user', action: 'agent.proposal.reviewed', subject: req.params.id, detail: { orderProposalId: r.preview.proposalId } })
    return send(r)
  })
  app.post<{ Params: { id: string } }>('/v1/agent-proposals/:id/dismiss', { preHandler: any, config: ctx.rl(30) }, async req => send({ proposal: await dismissProposal(actx, req.userId!, req.params.id) }))

  // ---- worker health (no auth needed for the coarse status; no user data) ----
  app.get('/v1/agents/worker/health', async () => send(await workerHealth(prisma)))
  app.get('/health/worker', async (_req, reply) => { const h = await workerHealth(prisma); return reply.code(h.healthy ? 200 : 503).send(send({ status: h.status, workers: h.workers.length, lastBeatAgeSec: h.workers[0]?.ageSec ?? null })) })

  // ---- worker-level emergency kill switch (operator only; disabled unless HELM_ADMIN_TOKEN is set) ----
  app.post('/v1/admin/agents/kill-switch', { config: ctx.rl(10) }, async (req, reply) => {
    const tok = process.env.HELM_ADMIN_TOKEN
    const got = String(req.headers['x-helm-admin-token'] ?? '')
    if (!tok || tok.length < 24 || got.length !== tok.length || !timingSafeEqual(Buffer.from(got), Buffer.from(tok))) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } })
    const b = z.object({ on: z.boolean(), reason: z.string().max(200).default('operator') }).parse(req.body)
    await prisma.systemControl.upsert({ where: { key: KILL_KEY }, create: { key: KILL_KEY, value: { on: b.on, reason: b.reason, at: new Date().toISOString() } }, update: { value: { on: b.on, reason: b.reason, at: new Date().toISOString() } } })
    await audit(prisma, { actor: 'operator', action: 'agents.kill_switch', detail: { on: b.on, reason: b.reason } })
    return { killSwitch: { on: b.on, reason: b.reason }, note: 'New evaluations and proposals are suspended while on. Existing exchange orders and protective stops are untouched.' }
  })

  // ---- backtesting ----
  const BT = z.object({
    provider: z.enum(['binance', 'bybit']), product: z.enum(['spot', 'perp']), asset: z.string().regex(/^[A-Z0-9]{2,12}$/), timeframe: z.enum(TIMEFRAMES),
    from: z.string().datetime(), to: z.string().datetime(), strategy: StrategySchema, agentId: z.string().optional(),
    config: z.object({
      initialCapital: z.number().min(10).max(10_000_000).default(10_000), sizing: z.union([z.object({ type: z.literal('notional'), value: z.number().positive().max(10_000_000) }), z.object({ type: z.literal('percent'), value: z.number().min(0.1).max(100) })]).default({ type: 'percent', value: 10 }),
      direction: z.enum(['long', 'short']).default('long'), leverage: z.number().min(1).max(20).default(1), feeRate: z.number().min(0).max(0.01).default(0.001), slippageBps: z.number().min(0).max(500).default(5),
      stopLossPct: z.number().min(0.1).max(50).nullable().default(null), takeProfitPct: z.number().min(0.1).max(500).nullable().default(null), fundingPctPer8h: z.number().min(-1).max(1).default(0), triggerOn: z.enum(['edge', 'level']).default('edge'),
    }).prefault({}),
  })
  app.post('/v1/backtests', { preHandler: user, config: ctx.rl(10) }, async (req, reply) => {
    const b = BT.parse(req.body)
    const from = Date.parse(b.from), to = Math.min(Date.parse(b.to), Date.now())
    if (to <= from) throw httpErr(400, 'INVALID_RANGE', 'End must be after start (and not in the future)')
    if ((to - from) / TF_MS[b.timeframe as Timeframe] > 5000) throw httpErr(400, 'RANGE_TOO_LARGE', 'At most 5000 candles per backtest; shorten the range or use a larger timeframe')
    if (b.config.direction === 'short' && b.product === 'spot') throw httpErr(400, 'INVALID_CONFIG', 'Short backtests need a perpetual instrument')
    if (b.product === 'spot' && b.config.leverage !== 1) throw httpErr(400, 'INVALID_CONFIG', 'Spot cannot use leverage')
    const strategy = { ...b.strategy, timeframe: b.timeframe }
    let hist
    try { hist = await ctx.md.history({ provider: b.provider, product: b.product, asset: b.asset }, b.timeframe, from, to) } catch (e) { throw httpErr(502, 'HISTORY_UNAVAILABLE', `Historical candles unavailable: ${(e as { code?: string; message?: string }).code ?? (e as Error).message}`) }
    if (hist.candles.length < 10) throw httpErr(422, 'NOT_ENOUGH_HISTORY', `Only ${hist.candles.length} candles available for this range`)
    let r
    try { r = runBacktest(hist.candles, strategy, b.config) } catch (e) { throw httpErr(400, 'BACKTEST_INVALID', (e as Error).message) }
    if (b.agentId) await getOwned(prisma, req.userId!, b.agentId)
    const eqStep = Math.max(1, Math.ceil(r.equity.length / 400))
    const saved = await prisma.strategyBacktest.create({ data: {
      userId: req.userId!, agentId: b.agentId ?? null, source: hist.source, instrument: `${b.provider}:${b.product}:${b.asset}-USDT`, timeframe: b.timeframe, fromTime: r.from ? new Date(r.from) : null, toTime: r.to ? new Date(r.to) : null,
      strategy: strategy as unknown as Prisma.InputJsonValue, config: b.config as unknown as Prisma.InputJsonValue, metrics: toJsonSafe({ ...r.metrics, bars: r.bars, warmupBars: r.warmupBars }) as Prisma.InputJsonValue,
      equity: r.equity.filter((_, i) => i % eqStep === 0 || i === r.equity.length - 1) as unknown as Prisma.InputJsonValue, assumptions: r.assumptions,
      trades: { create: r.trades.slice(0, 1000).map(t => ({ entryTime: new Date(t.entryTime), entryPrice: String(t.entryPrice), exitTime: new Date(t.exitTime), exitPrice: String(t.exitPrice), quantity: String(t.quantity), side: t.side, pnl: String(t.pnl), fees: String(t.fees), exitReason: t.exitReason })) },
    } })
    return reply.code(201).send(send({ id: saved.id, kind: r.kind, label: 'HISTORICAL BACKTEST — simulated on past candles, not exchange fills. Past performance does not guarantee future returns.', source: hist.source, bars: r.bars, warmupBars: r.warmupBars, from: r.from, to: r.to, metrics: r.metrics, trades: r.trades.slice(0, 200), equity: r.equity.filter((_, i) => i % eqStep === 0 || i === r.equity.length - 1), assumptions: r.assumptions }))
  })
  app.get('/v1/backtests', { preHandler: user }, async req => send({ backtests: await prisma.strategyBacktest.findMany({ where: { userId: req.userId! }, orderBy: { createdAt: 'desc' }, take: 30, select: { id: true, instrument: true, timeframe: true, fromTime: true, toTime: true, metrics: true, source: true, createdAt: true, agentId: true } }) }))
  app.get<{ Params: { id: string }; Querystring: { format?: string } }>('/v1/backtests/:id', { preHandler: user }, async (req, reply) => {
    const b = await prisma.strategyBacktest.findFirst({ where: { id: req.params.id, userId: req.userId! }, include: { trades: { orderBy: { entryTime: 'asc' } } } })
    if (!b) throw httpErr(404, 'NOT_FOUND', 'Backtest not found')
    if (req.query.format === 'csv') {
      const csv = backtestCsv({ trades: b.trades.map(t => ({ entryTime: t.entryTime.getTime(), entryPrice: Number(t.entryPrice), exitTime: t.exitTime.getTime(), exitPrice: Number(t.exitPrice), quantity: Number(t.quantity), side: t.side as 'long', pnl: Number(t.pnl), pnlPct: 0, fees: Number(t.fees), funding: 0, exitReason: t.exitReason as 'stop' })) } as never)
      return reply.header('content-type', 'text/csv').header('content-disposition', `attachment; filename="helm-backtest-${b.id}.csv"`).send(`# HELM historical backtest (simulated, not exchange fills) ${b.instrument} ${b.timeframe} source=${b.source}\n${csv}`)
    }
    return send({ backtest: { ...b, label: 'HISTORICAL BACKTEST' } })
  })

  // ---- notifications ----
  app.get<{ Querystring: { unread?: string; limit?: string } }>('/v1/notifications', { preHandler: any }, async req => {
    const rows = await prisma.notificationDelivery.findMany({ where: { userId: req.userId!, channel: 'in_app', status: { not: 'SUPPRESSED' }, ...(req.query.unread === '1' ? { readAt: null } : {}) }, orderBy: { createdAt: 'desc' }, take: lim(req.query.limit, 30, 100) })
    const unread = await prisma.notificationDelivery.count({ where: { userId: req.userId!, channel: 'in_app', status: { not: 'SUPPRESSED' }, readAt: null } })
    return send({ unread, notifications: rows.map(r => ({ id: r.id, agentId: r.agentId, proposalId: r.proposalId, severity: r.severity, title: r.title, body: r.body, createdAt: r.createdAt, readAt: r.readAt })), note: 'Opening a notification never authorises a trade.' })
  })
  app.post<{ Params: { id: string } }>('/v1/notifications/:id/read', { preHandler: any }, async req => { await prisma.notificationDelivery.updateMany({ where: { id: req.params.id, userId: req.userId! }, data: { readAt: new Date() } }); return { ok: true } })
  app.post('/v1/notifications/read-all', { preHandler: any }, async req => { const r = await prisma.notificationDelivery.updateMany({ where: { userId: req.userId!, readAt: null }, data: { readAt: new Date() } }); return { updated: r.count } })
  app.get('/v1/notifications/deliveries', { preHandler: user }, async req => send({ deliveries: await prisma.notificationDelivery.findMany({ where: { userId: req.userId! }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, channel: true, severity: true, title: true, status: true, attempts: true, error: true, createdAt: true, deliveredAt: true } }) }))
  const Pref = z.object({ enabled: z.boolean(), minSeverity: z.enum(['info', 'notice', 'warning', 'critical']), quietStart: z.number().int().min(0).max(23).nullable(), quietEnd: z.number().int().min(0).max(23).nullable(), cooldownSec: z.number().int().min(0).max(86_400) })
  app.get('/v1/notifications/preferences', { preHandler: user }, async req => {
    const p = await prisma.notificationPreference.findUnique({ where: { userId: req.userId! } })
    const channels = await prisma.notificationChannel.findMany({ where: { userId: req.userId!, revokedAt: null }, select: { id: true, kind: true, label: true, verified: true, createdAt: true } })
    return { preferences: p ?? { enabled: true, minSeverity: 'notice', quietStart: null, quietEnd: null, cooldownSec: 300 }, channels, supported: { in_app: true, g2: 'while the HELM glasses app is open (no background push to G2)', telegram: telegramConfigured() ? true : 'server has no Telegram bot configured', webpush: false, email: false } }
  })
  app.put('/v1/notifications/preferences', { preHandler: user }, async req => { const b = Pref.parse(req.body); await prisma.notificationPreference.upsert({ where: { userId: req.userId! }, create: { userId: req.userId!, ...b }, update: b }); return { preferences: b } })
  app.post('/v1/notifications/channels/telegram/link', { preHandler: user, config: ctx.rl(5) }, async req => {
    if (!telegramConfigured()) throw httpErr(422, 'TELEGRAM_UNAVAILABLE', 'Telegram notifications are not configured on this HELM server')
    return startTelegramLink(prisma, req.userId!)
  })
  app.delete<{ Params: { id: string } }>('/v1/notifications/channels/:id', { preHandler: user }, async req => {
    const r = await prisma.notificationChannel.updateMany({ where: { id: req.params.id, userId: req.userId!, revokedAt: null }, data: { revokedAt: new Date(), target: null } })
    if (!r.count) throw httpErr(404, 'NOT_FOUND', 'Channel not found')
    await prisma.notificationDelivery.updateMany({ where: { userId: req.userId!, status: 'PENDING' }, data: { status: 'FAILED', error: 'channel revoked' } })
    return { revoked: true }
  })
}
