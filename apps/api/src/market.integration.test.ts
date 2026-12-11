import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from './app'
import { evaluatePriceAlerts } from './engine/market-alerts'

const prisma = new PrismaClient({ datasources: { db: { url: process.env.HELM_TEST_DATABASE_URL ?? 'postgresql://helm@127.0.0.1:5444/helm_test' } } })
const secret = 'coingecko-unit-price-fixture'
const bitcoin = { id: 'bitcoin', name: 'Bitcoin', symbol: 'btc' }
const updatedAt = new Date().toISOString()
const now = Date.parse(updatedAt)
const outbound: string[] = []
const transcripts: string[] = []
let app: FastifyInstance
const headers = (token: string) => ({ authorization: `Bearer ${token}` })

beforeAll(async () => {
  vi.stubEnv('COINGECKO_API_KEY', secret)
  vi.stubEnv('COINGECKO_DISABLED', 'false')
  const fetchFixture: typeof fetch = async (url, init) => {
    const path = new URL(String(url))
    outbound.push(path.pathname)
    expect(new Headers(init?.headers).get('x-cg-pro-api-key')).toBe(secret)
    if (path.pathname.endsWith('/search')) return Response.json({ coins: [bitcoin] })
    if (path.pathname.endsWith('/market_chart')) return Response.json({ prices: [[now - 7200_000, 50000], [now - 3600_000, 51000], [now, 52000]], total_volumes: [] })
    if (path.pathname.endsWith('/markets')) return Response.json([{ ...bitcoin, current_price: 52000, market_cap: 1e12, total_volume: 20e9, price_change_percentage_24h: 1, last_updated: updatedAt }])
    return new Response(null, { status: 404 })
  }
  const aiFetch: typeof fetch = async url => {
    const path = new URL(String(url))
    expect(path.pathname).toBe('/v1/audio/transcriptions')
    return Response.json({ text: transcripts.shift() })
  }
  app = await buildApp({ prisma, credentialKey: randomBytes(32), coinGeckoFetch: fetchFixture, aiFetch, rateLimitScale: 100 })
})
afterAll(async () => { vi.unstubAllEnvs(); await app?.close(); await prisma.$disconnect() })

async function user() {
  const email = `market-${randomBytes(9).toString('hex')}@helm.test`
  const r = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: { email, password: 'local acceptance test' } })
  expect(r.statusCode, r.body).toBe(201)
  return { token: r.json().token as string, id: (await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })).id }
}

async function pair(token: string) {
  const start = (await app.inject({ method: 'POST', url: '/v1/pairing/start' })).json()
  const approve = await app.inject({ method: 'POST', url: '/v1/pairing/approve', headers: headers(token), payload: { code: start.code } })
  expect(approve.statusCode, approve.body).toBe(200)
  const claim = await app.inject({ method: 'POST', url: '/v1/pairing/claim', payload: { pairingId: start.pairingId, pollSecret: start.pollSecret } })
  expect(claim.statusCode, claim.body).toBe(200)
  return claim.json().deviceToken as string
}

describe('market assistant integration against a controlled provider fixture', () => {
  it('returns a chart without exchange connections and separates web and paired-device conversations', async () => {
    const owner = await user()
    const first = await pair(owner.token)
    const second = await pair(owner.token)
    const r = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(first), payload: { message: "Show me Bitcoin's seven-day chart" } })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.body).not.toContain(secret)
    const { conversationId, cards } = r.json()
    expect(cards[0]).toMatchObject({ kind: 'market', data: { days: 7, source: 'CoinGecko', series: [{ id: 'bitcoin', observations: 3 }] } })
    for (const token of [second, owner.token]) {
      const response = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(token), payload: { message: 'What about the last month?', conversationId } })
      expect(response.statusCode, response.body).toBe(404)
    }
    const follow = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(first), payload: { message: 'What about the last month?', conversationId } })
    expect(follow.json().cards[0].data.days).toBe(30)
    const marked = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(first), payload: { message: 'Mark resistance', preferAi: true, conversationId } })
    expect(marked.statusCode, marked.body).toBe(200)
    expect(marked.json().cards[0]).toMatchObject({ kind: 'market', data: { days: 30, levels: [{ kind: 'resistance', price: null }] } })
    expect(marked.json().text).toContain('Resistance unavailable')
    const longer = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(first), payload: { message: 'Make it ninety days', conversationId } })
    expect(longer.json()).toMatchObject({ engine: 'deterministic', cards: [{ kind: 'market', data: { days: 90, mark: 'resistance', series: [{ id: 'bitcoin' }] } }] })
    for (let i = 0; i < 6; i++) {
      const incidental = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(first), payload: { message: 'Latest news', conversationId } })
      expect(incidental.statusCode).toBe(200)
    }
    const afterGap = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(first), payload: { message: 'Seven days', conversationId } })
    expect(afterGap.json()).toMatchObject({ engine: 'deterministic', cards: [{ kind: 'market', data: { days: 7, mark: 'resistance', series: [{ id: 'bitcoin' }] } }] })
    expect(await prisma.tradingAccount.count({ where: { userId: owner.id } })).toBe(0)
    const admin = await app.inject({ method: 'GET', url: '/v1/admin/market-usage', headers: headers(owner.token) })
    expect(admin.statusCode).toBe(404)
    expect(outbound.some(p => p.endsWith('/market_chart'))).toBe(true)
  })

  it('retains the requested chart window while waiting for a token', async () => {
    const owner = await user()
    const request = (message: string, conversationId?: string) => app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(owner.token), payload: { message, conversationId } })
    const first = (await request('Mark resistance for 30 days')).json()
    expect(first.text).toMatch(/which token/i)
    expect((await request('Bitcoin', first.conversationId)).json().cards[0]).toMatchObject({ kind: 'market', data: { days: 30, mark: 'resistance', series: [{ id: 'bitcoin' }] } })
    expect((await request('Make it 14 days', first.conversationId)).json().text).toMatch(/which chart window/i)
  })

  it('uses the chart path for spoken requests even with a model connection', async () => {
    const owner = await user()
    const cfg = await app.inject({ method: 'POST', url: '/v1/ai/configs', headers: headers(owner.token), payload: {
      provider: 'openai', model: 'gpt-4o-mini', apiKey: 'stt-fixture-key', sttEnabled: true,
    } })
    expect(cfg.statusCode, cfg.body).toBe(200)
    const device = await pair(owner.token)
    transcripts.push('Show me Bitcoin’s chart for seven days', 'Mark resistance', 'Make it thirty days')
    let conversationId: string | undefined
    for (const [days, mark] of [[7, undefined], [7, 'resistance'], [30, 'resistance']] as const) {
      const res = await app.inject({ method: 'POST', url: '/v1/ai/voice', headers: headers(device), payload: {
        audioBase64: Buffer.alloc(16_000).toString('base64'), conversationId,
      } })
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json()).toMatchObject({ engine: 'deterministic', sttProvider: 'byok:openai', cards: [{ kind: 'market', data: { days, ...(mark && { mark }), series: [{ id: 'bitcoin' }] } }] })
      expect(res.headers['server-timing']).toMatch(/stt;dur=\d+, answer;dur=\d+/)
      conversationId = res.json().conversationId
    }
    expect(transcripts).toHaveLength(0)
  })

  it('requires alert approval and delivers a fresh one-time notification across concurrent worker attempts', async () => {
    const owner = await user()
    const turn = await app.inject({ method: 'POST', url: '/v1/ai/chat', headers: headers(owner.token), payload: { message: 'Alert me when Bitcoin rises above 51,000' } })
    expect(turn.json().cards[0]).toMatchObject({ kind: 'price_alert', data: { assetId: 'bitcoin', thresholdUsd: 51000, direction: 'above' } })
    expect(await prisma.marketPriceAlert.count({ where: { userId: owner.id } })).toBe(0)
    const draft = { assetId: 'bitcoin', thresholdUsd: 51000, direction: 'above' }
    const approval = await app.inject({ method: 'POST', url: '/v1/market/price-alerts', headers: headers(owner.token), payload: draft })
    expect(approval.statusCode, approval.body).toBe(201)
    const alert = approval.json().alert
    const evaluatedAt = new Date(Date.now() + 1000)
    const concurrent = await Promise.all([
      evaluatePriceAlerts(prisma, app.helmCtx.research, evaluatedAt),
      evaluatePriceAlerts(prisma, app.helmCtx.research, evaluatedAt),
    ])
    expect(concurrent.reduce((sum, count) => sum + count, 0)).toBe(1)
    expect(await prisma.marketPriceAlert.findUnique({ where: { id: alert.id } })).toMatchObject({ status: 'TRIGGERED' })
    expect(await prisma.notificationDelivery.count({ where: { userId: owner.id, dedupeKey: `market-price-alert:${alert.id}` } })).toBe(1)
  })
})
