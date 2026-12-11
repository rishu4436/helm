/** HELM Intelligence routes (BYOK). Keys go in, never come out. */
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { toJsonSafe } from '@helm/portfolio'
import { listModels } from '@helm/ai-engine'
import { requireUser, requireUserOrDevice } from '../auth'
import type { AppCtx } from '../app'
import { aiEgress, setFallbacks, chatTurn, configView, connOf, createConfig, ownedConfig, providerCatalog, resolveBase, revokeConfig, testConfig, updateConfig, usageToday, userStt, type AiCtx } from '../ai/service'
import { realSttFromEnv } from '@helm/voice-engine'
import { audit } from '../audit'
import { activateAgent, createAgent } from '../agents/service'
import { runBrief, runResearch } from '../ai/research'
import { marketBriefQuery, marketQuerySchema } from '@helm/shared'
import { alertDraft, createPriceAlert } from '../engine/market-alerts'
import { ResearchError } from '../engine/coingecko'

const Limits = z.object({ dailyRequests: z.number().int().min(1).max(5000), dailyTokens: z.number().int().min(1000).max(5_000_000), maxTokensPerReply: z.number().int().min(64).max(4000) }).partial()
const NewCfg = z.object({ provider: z.string().max(30), label: z.string().max(60).optional(), baseUrl: z.string().max(300).nullish(), model: z.string().min(1).max(120), apiKey: z.string().min(4).max(400).nullish(), sttEnabled: z.boolean().optional(), portfolioAccess: z.boolean().optional(), limits: Limits.optional() })
const EditCfg = z.object({ label: z.string().max(60), model: z.string().min(1).max(120), baseUrl: z.string().max(300).nullable(), apiKey: z.string().min(4).max(400), enabled: z.boolean(), isDefault: z.boolean(), sttEnabled: z.boolean(), portfolioAccess: z.boolean(), limits: Limits }).partial()
const Chat = z.object({ message: z.string().min(1).max(2000), conversationId: z.string().max(40).nullish(), channel: z.enum(['web', 'g2', 'voice']).optional(), preferAi: z.boolean().optional() })

export const aiRoutes = (ctx: AppCtx): FastifyPluginAsync => async app => {
  const { prisma, research } = ctx
  const user = requireUser(prisma)
  const any = requireUserOrDevice(prisma)
  const actx: AiCtx = { prisma, key: ctx.key, adapters: ctx.adapters, fetch: ctx.aiFetch, research }
  const send = (v: unknown) => toJsonSafe(v)

  app.post('/v1/market/research', { preHandler: any, config: ctx.rl(20) }, async req =>
    send(await runResearch(research, req.userId!, marketQuerySchema.parse(req.body))))
  app.post('/v1/market/brief', { preHandler: any, config: ctx.rl(20) }, async req =>
    send(await runBrief(research, req.userId!, marketBriefQuery.parse(req.body))))

  app.get('/v1/market/price-alerts', { preHandler: any }, async req => ({
    alerts: await prisma.marketPriceAlert.findMany({ where: { userId: req.userId! }, orderBy: { createdAt: 'desc' }, take: 50 }),
  }))
  app.post('/v1/market/price-alerts', { preHandler: any, config: ctx.rl(10) }, async (req, reply) => {
    const draft = alertDraft.parse(req.body)
    const alert = await createPriceAlert(prisma, research, req.userId!, draft).catch(error => {
      if (error instanceof ResearchError) throw Object.assign(new Error(error.message), { statusCode: 422 })
      throw error
    })
    await audit(prisma, { userId: req.userId!, actor: req.deviceId ? 'device' : 'user', action: 'market.price_alert.approved', subject: alert.id })
    return reply.code(201).send(send({ alert }))
  })
  app.delete<{ Params: { id: string } }>('/v1/market/price-alerts/:id', { preHandler: any, config: ctx.rl(15) }, async req => {
    const changed = await prisma.marketPriceAlert.updateMany({ where: { id: req.params.id, userId: req.userId!, status: 'ACTIVE' }, data: { status: 'CANCELLED' } })
    if (!changed.count) throw Object.assign(new Error('Active alert not found'), { statusCode: 404 })
    await audit(prisma, { userId: req.userId!, actor: req.deviceId ? 'device' : 'user', action: 'market.price_alert.cancelled', subject: req.params.id })
    return { ok: true }
  })

  app.get('/v1/admin/market-usage', { preHandler: user, config: ctx.rl(8) }, async req => {
    const admins = (process.env.HELM_MARKET_ADMIN_USER_IDS ?? '').split(',').map(id => id.trim())
    if (!admins.includes(req.userId!)) throw Object.assign(new Error('Not found'), { statusCode: 404 })
    const query = z.object({ verify: z.literal('true').optional() }).parse(req.query)
    const month = new Date().toISOString().slice(0, 7)
    const featurePrefix = `feature:${month}:`
    const userPrefix = `user-month:${month}:`
    const [total, features, users] = await Promise.all([
      prisma.marketUsageCounter.findUnique({ where: { key: `month:${month}` } }),
      prisma.marketUsageCounter.findMany({ where: { key: { startsWith: featurePrefix } }, orderBy: { count: 'desc' }, take: 20 }),
      prisma.marketUsageCounter.findMany({ where: { key: { startsWith: userPrefix } }, orderBy: { count: 'desc' }, take: 20 }),
    ])
    const upstreamError = query.verify ? await research.verifyUsage(req.userId!).then(() => false, () => true) : false
    const status = research.status()
    // A verified refresh can consume one request, so read the budget total afterwards when requested.
    const used = query.verify ? (await prisma.marketUsageCounter.findUnique({ where: { key: `month:${month}` } }))?.count ?? 0 : total?.count ?? 0
    return { month, configuredRequestsUsed: used, configuredRequestsRemaining: Math.max(0, status.configuredBudget - used),
      budgetWarning: used >= status.configuredBudget * .8, ...status, upstreamError,
      features: features.map(r => ({ name: r.key.slice(featurePrefix.length), count: r.count })),
      users: users.map(r => ({ userId: r.key.slice(userPrefix.length), count: r.count })),
    }
  })

  app.get('/v1/ai/providers', async () => ({ providers: providerCatalog(), selfHosted: providerCatalog().some(p => p.local && p.available), note: 'Bring your own key. HELM never pays for or proxies AI usage; your key is encrypted at rest and only used for your requests.' }))

  app.get('/v1/ai/configs', { preHandler: user }, async req => {
    const rows = await prisma.aiProviderConfig.findMany({ where: { userId: req.userId!, revokedAt: null }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })
    const usage = await usageToday(prisma, req.userId!)
    return send({ configs: rows.map(r => configView(r, usage.get(r.id))) })
  })
  app.post('/v1/ai/configs', { preHandler: user, config: ctx.rl(20) }, async req => send({ config: configView(await createConfig(actx, req.userId!, NewCfg.parse(req.body))) }))
  app.put<{ Params: { id: string } }>('/v1/ai/configs/:id', { preHandler: user, config: ctx.rl(30) }, async req => send({ config: configView(await updateConfig(actx, req.userId!, req.params.id, EditCfg.parse(req.body))) }))
  app.delete<{ Params: { id: string } }>('/v1/ai/configs/:id', { preHandler: user }, async req => { await revokeConfig(actx, req.userId!, req.params.id); return { ok: true, note: 'Key deleted from HELM. Also revoke it at your provider if it may be exposed.' } })
  app.post<{ Params: { id: string } }>('/v1/ai/configs/:id/test', { preHandler: user, config: ctx.rl(10) }, async req => send(await testConfig(actx, req.userId!, req.params.id)))

  // Model discovery for the wizard (before or after saving). Key is used once and discarded.
  app.post('/v1/ai/models', { preHandler: user, config: ctx.rl(10) }, async req => {
    const b = z.object({ provider: z.string().max(30).optional(), baseUrl: z.string().max(300).nullish(), apiKey: z.string().max(400).nullish(), configId: z.string().max(40).optional() }).parse(req.body)
    let conn
    if (b.configId) conn = await connOf(actx, req.userId!, await ownedConfig(prisma, req.userId!, b.configId))
    else { if (!b.provider) throw Object.assign(new Error('provider required'), { statusCode: 400 }); conn = { provider: b.provider as never, baseUrl: await resolveBase(b.provider, b.baseUrl), apiKey: b.apiKey ?? null, fetch: aiEgress(actx) } }
    try { return { models: (await listModels(conn)).slice(0, 200) } } catch { return { models: [], note: 'Could not list models; type the model name.' } }
  })

  // Opt-in fallback policy: an explicit, ordered list. Unlisted connections are never used automatically.
  app.get('/v1/ai/fallback', { preHandler: user }, async req => {
    const rows = await prisma.aiProviderConfig.findMany({ where: { userId: req.userId!, revokedAt: null, fallbackOrder: { not: null } }, orderBy: { fallbackOrder: 'asc' }, select: { id: true } })
    return { fallbackConfigIds: rows.map(r => r.id), note: 'Only your default connection is used unless you opt other connections in here.' }
  })
  app.put('/v1/ai/fallback', { preHandler: user, config: ctx.rl(20) }, async req => send(await setFallbacks(actx, req.userId!, z.object({ configIds: z.array(z.string().max(40)).max(8) }).parse(req.body).configIds)))

  app.get('/v1/ai/usage', { preHandler: user }, async req => {
    const rows = await prisma.aiUsage.findMany({ where: { userId: req.userId! }, orderBy: { day: 'desc' }, take: 60 })
    return { usage: rows, note: 'Usage is billed by your provider to your own account. HELM enforces your daily limits before each call.' }
  })

  app.post('/v1/ai/chat', { preHandler: any, config: ctx.rl(30) }, async req => {
    const b = Chat.parse(req.body)
    const r = await chatTurn(actx, req.userId!, { ...b, deviceId: req.deviceId, channel: req.deviceId ? 'g2' : b.channel ?? 'web' })
    await audit(prisma, { userId: req.userId, actor: req.deviceId ? 'device' : 'user', action: 'ai.chat', subject: r.conversationId, detail: { engine: r.engine, provider: r.provider, cards: r.cards.map(c => c.kind), tools: r.toolCalls.map(t => t.name), fallback: !!r.fallback } })
    return send(r)
  })

  // Speech → text → chat. STT order: user's own key (opt-in) → server's local faster-whisper → typed fallback.
  app.post('/v1/ai/voice', { preHandler: any, config: ctx.rl(20), bodyLimit: 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ audioBase64: z.string().max(515_000).regex(/^[A-Za-z0-9+/]+={0,2}$/), sampleRate: z.literal(16000).default(16000), conversationId: z.string().max(40).nullish(), channel: z.enum(['web', 'g2', 'voice']).optional() }).parse(req.body)
    const pcm = Buffer.from(b.audioBase64, 'base64')
    if (pcm.length < 8000 || pcm.length > 384_000 || pcm.length % 2 !== 0) return { needsTyping: true, message: 'No usable microphone audio. Hold the control and speak, or type your request.' }
    const started = performance.now()
    const local = realSttFromEnv()
    const preferred = await userStt(actx, req.userId!)
    const stt = preferred ?? local
    if (!stt) return { needsTyping: true, message: 'Speech recognition is unavailable. You can type your question.' }
    const options = { sampleRate: b.sampleRate, profile: 'interactive' as const }
    const t = await stt.transcribe(pcm, options).catch(() => preferred && local ? local.transcribe(pcm, options).catch(() => null) : null)
    const spokenAt = performance.now()
    reply.header('Server-Timing', `stt;dur=${Math.round(spokenAt - started)}`)
    if (!t) return { needsTyping: true, message: 'Speech recognition failed. Try again or type your question.' }
    if (!t.text.trim()) return { needsTyping: true, transcript: '', sttProvider: t.provider, message: 'Heard nothing. Try again or type.' }
    if (t.confidence !== null && t.confidence < 0.45) return { needsTyping: true, message: 'I did not hear that clearly. Try again or type your request.' }
    const r = await chatTurn(actx, req.userId!, { message: t.text, conversationId: b.conversationId, deviceId: req.deviceId, channel: req.deviceId ? 'g2' : 'voice' })
    reply.header('Server-Timing', `stt;dur=${Math.round(spokenAt - started)}, answer;dur=${Math.round(performance.now() - spokenAt)}`)
    return send({ transcript: t.text, sttProvider: t.provider, sttLabel: t.label ?? null, ...r })
  })

  // Save an Ask HELM agent draft from the companion OR the paired glasses. activate=true is the user's explicit approval tap;
  // the policy is re-validated server-side exactly like Agent Studio, and agents still never execute (they monitor / prepare).
  app.post('/v1/ai/agent-drafts', { preHandler: any, config: ctx.rl(20) }, async (req, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(60), policy: z.record(z.string(), z.unknown()), activate: z.boolean().default(false) }).parse(req.body)
    const ac = { prisma, key: ctx.key, adapters: ctx.adapters }
    const created = await createAgent(ac, req.userId!, { name: b.name, policy: b.policy }) as { agent: { id: string; version?: number } }
    let activated = false
    if (b.activate) { await activateAgent(ac, req.userId!, created.agent.id, { approve: true, version: 1 }); activated = true }
    await audit(prisma, { userId: req.userId, actor: req.deviceId ? 'device' : 'user', action: 'ai.agent_draft.saved', subject: created.agent.id, detail: { activated } })
    return reply.code(201).send({ id: created.agent.id, activated })
  })

  app.get('/v1/ai/conversations', { preHandler: any }, async req => {
    const rows = await prisma.aiConversation.findMany({ where: { userId: req.userId!, deviceId: req.deviceId ?? null }, orderBy: { updatedAt: 'desc' }, take: 30, include: { _count: { select: { messages: true } } } })
    return { conversations: rows.map(r => ({ id: r.id, title: r.title, channel: r.channel, updatedAt: r.updatedAt, messages: r._count.messages })) }
  })
  app.get<{ Params: { id: string } }>('/v1/ai/conversations/:id', { preHandler: any }, async req => {
    const c = await prisma.aiConversation.findFirst({ where: { id: req.params.id, userId: req.userId!, deviceId: req.deviceId ?? null } })
    if (!c) throw Object.assign(new Error('Not found'), { statusCode: 404 })
    const msgs = await prisma.aiMessage.findMany({ where: { conversationId: c.id }, orderBy: { at: 'asc' }, take: 200 })
    return send({ conversation: c, messages: msgs.map(m => ({ id: m.id, role: m.role, content: m.content, cards: m.cards, engine: m.engine, provider: m.provider, model: m.model, fallback: m.fallback, at: m.at })) })
  })
  app.delete<{ Params: { id: string } }>('/v1/ai/conversations/:id', { preHandler: user }, async req => {
    const r = await prisma.aiConversation.deleteMany({ where: { id: req.params.id, userId: req.userId!, deviceId: null } })
    return { ok: r.count > 0 }
  })
}
