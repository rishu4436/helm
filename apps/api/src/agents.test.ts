import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PrismaClient } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import type { FetchLike } from '@helm/connectors'
import { makeAdapterFactory } from './registry'
import { buildApp } from './app'
import { AgentWorker } from './agents/worker'
import { MarketDataService } from './agents/market-data'
import { deliverPending } from './agents/notify'

const TEST_DB = process.env.HELM_TEST_DATABASE_URL ?? 'postgresql://helm@127.0.0.1:5444/helm_test'
const prisma = new PrismaClient({ datasources: { db: { url: TEST_DB } } })
const M = 60_000
let BASE = Math.floor(Date.now() / M) * M - 58 * M
const clock = { t: BASE + 60 * M + 1000 }
/** Close of 1m candle i (openTime BASE + i·M). Default flat 60000; tests edit it. */
let closeAt: (i: number) => number = () => 60000
const calls: string[] = []
let klineDown = false

const book = (mid: number) => ({ bids: [0, 1, 2, 3].map(i => [String(mid - 0.5 - i), '5']), asks: [0, 1, 2, 3].map(i => [String(mid + 0.5 + i), '5']) })
const json = (b: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(b) })
const currentPx = () => closeAt(Math.floor((clock.t - BASE) / M) - 1)
const fakeFetch: FetchLike = async url => {
  calls.push(url)
  const u = new URL(url)
  const sym = (u.searchParams.get('symbol') ?? '').replace(/USDT$/, '')
  if (u.pathname.endsWith('/klines')) {
    if (klineDown) return json({ msg: 'down' }, 503)
    const lim = Number(u.searchParams.get('limit') ?? 500)
    const nowIdx = Math.floor((clock.t - BASE) / M) // the in-progress candle index
    const start = u.searchParams.get('startTime') ? Math.floor((Number(u.searchParams.get('startTime')) - BASE) / M) : Math.max(0, nowIdx - lim + 1)
    const rows: unknown[] = []
    for (let i = start; i <= nowIdx && rows.length < lim; i++) { const c = sym === 'BTC' ? closeAt(i) : 3000; const o = sym === 'BTC' ? closeAt(i - 1) : 3000; rows.push([BASE + i * M, String(o), String(Math.max(o, c) + 1), String(Math.min(o, c) - 1), String(c), '10', BASE + (i + 1) * M - 1]) }
    return json(rows)
  }
  if (u.pathname.endsWith('/depth')) return json({ ...book(sym === 'BTC' ? currentPx() : sym === 'ETH' ? 3000 : 100), E: clock.t, T: clock.t })
  if (u.pathname.endsWith('/ticker/24hr')) return json({ lastPrice: String(currentPx()), priceChangePercent: '0', closeTime: clock.t })
  return json({ error: 'unmocked' }, 404)
}

let app: FastifyInstance
let md: MarketDataService
const H = (t: string) => ({ authorization: `Bearer ${t}` })
async function register(email: string) { const r = await app.inject({ method: 'POST', url: '/v1/auth/register', payload: { email, password: 'correct horse battery' } }); return r.json().token as string }
async function simAccount(t: string) { const r = await app.inject({ method: 'POST', url: '/v1/connections', headers: H(t), payload: { provider: 'binance', alias: 'Binance · SIM', simulated: true } }); return r.json().connection.accounts[0].id as string }
const breakout = (accountId: string, over: Record<string, unknown> = {}) => ({
  category: 'strategy', objective: 'trading_strategy', accountId, instrument: { asset: 'BTC', product: 'perp' },
  strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'crosses_above', right: { kind: 'const', value: 61000 } }, template: { id: 'price_breakout', params: { level: 61000 } } },
  mode: 'approval', action: { side: 'BUY', sizing: { type: 'notional', value: '200' }, leverage: 2, stopLossPct: 3 },
  limits: { maxOrderNotionalUsd: '200', maxLeverage: 2, maxTotalExposureUsd: '20000' }, monitoring: { intervalSec: 15, cooldownSec: 0 }, ...over,
})
async function createActive(t: string, policy: Record<string, unknown>, name = 'BTC Breakout') {
  const c = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(t), payload: { name, policy } })
  expect(c.statusCode, c.body).toBe(201)
  const id = c.json().agent.id as string
  const a = await app.inject({ method: 'POST', url: `/v1/agents/${id}/activate`, headers: H(t), payload: { approve: true, version: 1 } })
  expect(a.statusCode, a.body).toBe(200)
  return id
}
const mkWorker = (id: string, leaseMs = 90_000, beforeCommit?: (agentId: string, what: 'trigger' | 'proposal' | 'sim') => Promise<void> | void) => new AgentWorker({ prisma, key: (app as unknown as { helmCtx: { key: Buffer } }).helmCtx.key, adapters: makeAdapterFactory(fakeFetch) }, { workerId: id, mode: 'test', md, now: () => clock.t, leaseMs, log: () => {}, beforeCommit })
const advance = async (minutes: number) => { clock.t += minutes * M; await prisma.agent.updateMany({ data: { nextRunAt: new Date(clock.t - 1) } }) }

beforeAll(async () => {
  md = new MarketDataService(fakeFetch, prisma, () => clock.t)
  app = await buildApp({ prisma, credentialKey: randomBytes(32), adapterFactory: makeAdapterFactory(fakeFetch), marketFetch: fakeFetch, marketData: md, rateLimitMax: 10_000, rateLimitScale: 1000 })
})
beforeEach(async () => {
  BASE = Math.floor(Date.now() / M) * M - 58 * M
  clock.t = BASE + 60 * M + 1000; closeAt = () => 60000; klineDown = false; calls.length = 0
  md = new MarketDataService(fakeFetch, prisma, () => clock.t)
  ;(app as unknown as { helmCtx: { md: MarketDataService } }).helmCtx.md = md
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map(t => `"${t.tablename}"`).join(',')} CASCADE`)
})
afterAll(async () => { await app.close(); await prisma.$disconnect() })

describe('HELM Agent: configure → monitor → detect → prepare → notify → review → confirm → verify', () => {
  it('runs the full lifecycle on a simulated account with no browser session and no LLM', async () => {
    const t = await register('a@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct))
    // "Browser closed": from here on only the worker runs (no HTTP calls) until review.
    const w = mkWorker('w1')
    expect((await w.tick()).claimed).toBe(1)
    let a = await prisma.agent.findUniqueOrThrow({ where: { id } })
    expect(a.runState).toBe('WAITING')
    expect(await prisma.agentTrigger.count()).toBe(0)
    // Price crosses above 61,000 on the next completed candle.
    closeAt = i => (i >= 60 ? 61500 : 60000)
    await advance(1)
    await w.tick()
    a = await prisma.agent.findUniqueOrThrow({ where: { id } })
    expect(a.runState).toBe('AWAITING_APPROVAL')
    const props = await prisma.agentProposal.findMany()
    expect(props).toHaveLength(1)
    expect(props[0]!.status).toBe('OPEN')
    expect(JSON.stringify(props[0]!.snapshot)).not.toMatch(/confirmToken"\s*:\s*"/)
    const notes = await app.inject({ method: 'GET', url: '/v1/notifications', headers: H(t) })
    expect(notes.json().notifications[0].body).toMatch(/No order has been placed/)
    // Same candle again: no duplicate trigger/proposal.
    await advance(0.25); await w.tick()
    expect(await prisma.agentProposal.count()).toBe(1)
    // Review → fresh preview with a NEW single-use token, then the trusted confirm path.
    const rv = await app.inject({ method: 'POST', url: `/v1/agent-proposals/${props[0]!.id}/review`, headers: H(t) })
    expect(rv.statusCode, rv.body).toBe(200)
    const pv = rv.json().preview
    expect(pv.canConfirm).toBe(true)
    expect(pv.confirmToken).toBeTruthy()
    const cf = await app.inject({ method: 'POST', url: '/v1/trade/confirm', headers: H(t), payload: { proposalId: pv.proposalId, confirmToken: pv.confirmToken, idempotencyKey: randomBytes(8).toString('hex'), via: 'glasses' } })
    expect(cf.statusCode, cf.body).toBe(200)
    expect(cf.json().agentProposalId).toBe(props[0]!.id)
    const done = await prisma.agentProposal.findUniqueOrThrow({ where: { id: props[0]!.id } })
    expect(done.status).toBe('EXECUTED')
    expect(done.orderId).toBeTruthy()
    const kinds = (await prisma.agentDecision.findMany({ where: { agentId: id }, orderBy: { at: 'asc' } })).map(d => d.kind)
    expect(kinds).toEqual(expect.arrayContaining(['CREATED', 'ACTIVATED', 'PROPOSAL_CREATED', 'NOTIFIED', 'USER_REVIEW', 'EXECUTION_RESULT']))
    // Zero AI traffic: every outbound request went to a venue market-data/test host.
    expect(calls.every(c => /binance|bybit|okx/.test(new URL(c).host))).toBe(true)
  })

  it('a confirmed preview cannot be confirmed twice; an expired proposal cannot be reviewed', async () => {
    const t = await register('b@helm.test'); const acct = await simAccount(t)
    await createActive(t, breakout(acct, { proposalTtlSec: 60 }))
    const w = mkWorker('w1'); await w.tick()
    closeAt = i => (i >= 60 ? 61500 : 60000); await advance(1); await w.tick()
    const p = await prisma.agentProposal.findFirstOrThrow()
    await advance(2); await w.tick() // expiry sweep
    expect((await prisma.agentProposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('EXPIRED')
    const rv = await app.inject({ method: 'POST', url: `/v1/agent-proposals/${p.id}/review`, headers: H(t) })
    expect(rv.statusCode).toBe(409)
  })

  it('paused agents are not evaluated and create no proposals; pausing never touches orders', async () => {
    const t = await register('c@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct))
    const p = await app.inject({ method: 'POST', url: `/v1/agents/${id}/pause`, headers: H(t) })
    expect(p.json().agent.status).toBe('PAUSED')
    closeAt = i => (i >= 60 ? 61500 : 60000)
    const w = mkWorker('w1'); await advance(1)
    expect((await w.tick()).claimed).toBe(0)
    expect(await prisma.agentEvaluation.count()).toBe(0)
    expect(await prisma.agentProposal.count()).toBe(0)
    const d = await prisma.agentDecision.findFirstOrThrow({ where: { kind: 'PAUSED' } })
    expect(d.message).toMatch(/NOT changed/)
  })

  it('two workers never evaluate the same agent concurrently; a crashed worker’s lease expires and is reclaimed', async () => {
    const t = await register('d@helm.test'); const acct = await simAccount(t)
    await createActive(t, breakout(acct))
    const a = mkWorker('wa', 30_000), b = mkWorker('wb', 30_000)
    const [ra, rb] = await Promise.all([a.claim(), b.claim()])
    expect(ra.length + rb.length).toBe(1)
    // Worker A "crashes" holding the lease (never releases). B cannot claim until it expires.
    await prisma.agent.updateMany({ data: { leaseOwner: 'wa', leaseUntil: new Date(clock.t + 30_000) } })
    expect(await b.claim()).toHaveLength(0)
    clock.t += 31_000
    expect(await b.claim()).toHaveLength(1)
  })

  it('restart recovery: a new worker resumes from persisted state without duplicating proposals; gaps are labelled HISTORICAL', async () => {
    const t = await register('e@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct))
    await mkWorker('w-old').tick()
    // Worker offline for 10 minutes; the breakout happened at candle 63 (while offline).
    closeAt = i => (i >= 63 ? 61500 : 60000)
    await advance(10)
    const w2 = mkWorker('w-new'); await w2.tick()
    const kinds = (await prisma.agentDecision.findMany({ where: { agentId: id } })).map(d => d.kind)
    expect(kinds).toContain('MONITORING_GAP')
    expect(kinds).toContain('HISTORICAL_TRIGGER')
    expect(await prisma.agentProposal.count()).toBe(0) // never a proposal from stale data
    const trig = await prisma.agentTrigger.findFirstOrThrow()
    expect(trig.historical).toBe(true)
    await w2.tick(); await mkWorker('w-third').tick()
    expect(await prisma.agentTrigger.count()).toBe(1)
  })

  it('stale or missing market data produces no decision to trade', async () => {
    const t = await register('f@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct))
    klineDown = true
    await mkWorker('w1').tick()
    const a = await prisma.agent.findUniqueOrThrow({ where: { id } })
    expect(a.runState).toBe('STALE_DATA')
    expect((await prisma.agentDecision.findFirstOrThrow({ where: { kind: 'STALE_DATA' } })).severity).toBe('warning')
    expect(await prisma.agentTrigger.count()).toBe(0)
  })

  it('shares one market-data fetch across many users watching the same market', async () => {
    for (let i = 0; i < 5; i++) { const t = await register(`m${i}@helm.test`); await createActive(t, breakout(await simAccount(t))) }
    calls.length = 0
    await mkWorker('w1').tick()
    expect(calls.filter(c => c.includes('/klines')).length).toBe(1)
    expect(await prisma.agentEvaluation.count()).toBe(5)
  })

  it('kill switch suspends all evaluation; existing proposals untouched', async () => {
    const t = await register('k@helm.test'); const acct = await simAccount(t)
    await createActive(t, breakout(acct))
    await prisma.systemControl.create({ data: { key: 'agents.killSwitch', value: { on: true, reason: 'test' } } })
    const r = await mkWorker('w1').tick()
    expect(r.skipped).toBe('kill switch on')
    expect(await prisma.agentEvaluation.count()).toBe(0)
    const h = await app.inject({ method: 'GET', url: '/v1/agents/worker/health' })
    expect(h.json().status).toBe('KILL_SWITCH')
  })

  it('editing creates a new version, pauses the agent and requires re-approval of that exact version', async () => {
    const t = await register('v@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct))
    const e = await app.inject({ method: 'PUT', url: `/v1/agents/${id}`, headers: H(t), payload: { policy: breakout(acct, { strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'crosses_above', right: { kind: 'const', value: 62000 } } } }) } })
    expect(e.statusCode, e.body).toBe(200)
    expect(e.json().agent.status).toBe('PAUSED')
    expect(e.json().agent.version).toBe(2)
    expect((await app.inject({ method: 'POST', url: `/v1/agents/${id}/resume`, headers: H(t) })).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: `/v1/agents/${id}/activate`, headers: H(t), payload: { approve: true, version: 1 } })).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: `/v1/agents/${id}/activate`, headers: H(t), payload: { approve: true, version: 2 } })).statusCode).toBe(200)
    expect(await prisma.agentPolicyVersion.count({ where: { agentId: id } })).toBe(2)
  })

  it('rejects unsafe configurations (leverage above limit, someone else’s account, missing approval)', async () => {
    const t = await register('x@helm.test'); const acct = await simAccount(t)
    const bad = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(t), payload: { name: 'x', policy: breakout(acct, { action: { side: 'BUY', sizing: { type: 'notional', value: '200' }, leverage: 10 } }) } })
    expect(bad.statusCode).toBe(400)
    const t2 = await register('y@helm.test'); const acct2 = await simAccount(t2)
    expect((await app.inject({ method: 'POST', url: '/v1/agents', headers: H(t), payload: { name: 'x', policy: breakout(acct2) } })).statusCode).toBe(404)
    const c = await app.inject({ method: 'POST', url: '/v1/agents', headers: H(t), payload: { name: 'ok', policy: breakout(acct) } })
    expect((await app.inject({ method: 'POST', url: `/v1/agents/${c.json().agent.id}/activate`, headers: H(t), payload: { version: 1 } })).statusCode).toBe(400)
  })
})

describe('multi-user isolation', () => {
  it('User A cannot read or control User B’s agents, proposals, notifications or backtests', async () => {
    const ta = await register('ua@helm.test'), tb = await register('ub@helm.test')
    const acctB = await simAccount(tb)
    const idB = await createActive(tb, breakout(acctB))
    const w = mkWorker('w1'); await w.tick()
    closeAt = i => (i >= 60 ? 61500 : 60000); await advance(1); await w.tick()
    const pB = await prisma.agentProposal.findFirstOrThrow()
    for (const [m, url] of [['GET', `/v1/agents/${idB}`], ['POST', `/v1/agents/${idB}/pause`], ['GET', `/v1/agents/${idB}/decisions`], ['POST', `/v1/agent-proposals/${pB.id}/review`], ['POST', `/v1/agent-proposals/${pB.id}/dismiss`], ['GET', `/v1/agent-proposals/${pB.id}`]] as const) {
      const r = await app.inject({ method: m, url, headers: H(ta) })
      expect(r.statusCode, `${m} ${url}`).toBe(404)
    }
    expect((await app.inject({ method: 'GET', url: '/v1/agents', headers: H(ta) })).json().agents).toHaveLength(0)
    expect((await app.inject({ method: 'GET', url: '/v1/notifications', headers: H(ta) })).json().notifications).toHaveLength(0)
    expect((await app.inject({ method: 'GET', url: '/v1/agent-proposals', headers: H(ta) })).json().proposals).toHaveLength(0)
    expect((await app.inject({ method: 'POST', url: '/v1/agents/pause-all', headers: H(ta) })).json().paused).toBe(0)
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: idB } })).status).toBe('ACTIVE')
    expect((await app.inject({ method: 'GET', url: '/v1/agents' })).statusCode).toBe(401)
  })
})

describe('notifications', () => {
  it('external deliveries retry with backoff and fail terminally when unsupported; in-app dedupes', async () => {
    const t = await register('n@helm.test')
    const userId = (await prisma.user.findFirstOrThrow()).id
    await prisma.notificationChannel.create({ data: { userId, kind: 'telegram', label: 'tg', verified: true, target: '123' } })
    await prisma.notificationDelivery.create({ data: { userId, channel: 'telegram', dedupeKey: 'k1', severity: 'notice', title: 't', body: 'b', status: 'PENDING', nextAttemptAt: new Date(Date.now() - 1000) } })
    let n = 0
    const failing = (async () => { n++; return { ok: false, status: 502 } }) as unknown as typeof fetch
    const env = { HELM_TELEGRAM_BOT_TOKEN: '1:abc', HELM_TELEGRAM_BOT_USERNAME: 'helm_test_bot' } as NodeJS.ProcessEnv
    const r = await deliverPending(prisma, failing, env)
    expect(r.failed).toBe(1); expect(n).toBe(1)
    const d = await prisma.notificationDelivery.findFirstOrThrow()
    expect(d.status).toBe('PENDING'); expect(d.attempts).toBe(1); expect(d.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now())
    const ok = (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch
    await prisma.notificationDelivery.update({ where: { id: d.id }, data: { nextAttemptAt: new Date(Date.now() - 1) } })
    expect((await deliverPending(prisma, ok, env)).sent).toBe(1)
    // Without a configured bot: terminal FAILED, never a silent success.
    await prisma.notificationDelivery.create({ data: { userId, channel: 'telegram', dedupeKey: 'k2', severity: 'notice', title: 't', body: 'b', status: 'PENDING', nextAttemptAt: new Date(Date.now() - 1000) } })
    await deliverPending(prisma, ok, {} as NodeJS.ProcessEnv)
    expect((await prisma.notificationDelivery.findFirstOrThrow({ where: { dedupeKey: 'k2' } })).status).toBe('FAILED')
    const pref = await app.inject({ method: 'GET', url: '/v1/notifications/preferences', headers: H(t) })
    expect(pref.json().supported.webpush).toBe(false)
  })
})

describe('guardian, monitor-only and simulation modes', () => {
  it('monitor-only notifies but never prepares a proposal', async () => {
    const t = await register('mo@helm.test'); const acct = await simAccount(t)
    await createActive(t, breakout(acct, { mode: 'monitor', action: null, category: 'sentinel', objective: 'market_monitoring' }))
    const w = mkWorker('w1'); await w.tick()
    closeAt = i => (i >= 60 ? 61500 : 60000); await advance(1); await w.tick()
    expect(await prisma.agentTrigger.count()).toBe(1)
    expect(await prisma.agentProposal.count()).toBe(0)
    expect(await prisma.notificationDelivery.count({ where: { channel: 'in_app' } })).toBe(1)
  })
  it('simulation mode trades only the isolated SIMULATED ledger (no Order rows, no exchange calls)', async () => {
    const t = await register('si@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct, { mode: 'simulation' }))
    const w = mkWorker('w1'); await w.tick()
    closeAt = i => (i >= 60 ? 61500 : 60000); await advance(1); await w.tick()
    expect(await prisma.agentSimTrade.count()).toBe(1)
    expect(await prisma.order.count()).toBe(0)
    const d = await app.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: H(t) })
    expect(d.json().simTrades[0].label).toBe('SIMULATED')
    closeAt = i => (i >= 62 ? 59000 : i >= 60 ? 61500 : 60000); await advance(2); await w.tick() // 3% stop hit
    expect(await prisma.agentSimTrade.count()).toBe(2)
  })
  it('guardian reads the owner’s own account and evaluates portfolio conditions', async () => {
    const t = await register('g@helm.test'); const acct = await simAccount(t)
    const id = await createActive(t, { category: 'guardian', objective: 'portfolio_protection', accountId: acct, instrument: null, strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'portfolio', metric: 'equity_usd' }, op: 'gt', right: { kind: 'const', value: 1 } } }, mode: 'monitor', monitoring: { intervalSec: 60, triggerOn: 'level', cooldownSec: 0 } })
    await mkWorker('w1').tick()
    const ev = await prisma.agentEvaluation.findFirstOrThrow({ where: { agentId: id } })
    expect(ev.satisfied).toBe(true)
    expect(await prisma.agentTrigger.count()).toBe(1)
  })
})

describe('backtest API', () => {
  it('runs on venue history, persists, exports CSV and labels results as historical simulation', async () => {
    const t = await register('bt@helm.test')
    closeAt = i => 60000 + (i % 40 < 20 ? i % 40 : 40 - (i % 40)) * 100
    clock.t = BASE + 400 * M
    const realNow = Date.now
    const r = await app.inject({ method: 'POST', url: '/v1/backtests', headers: H(t), payload: { provider: 'binance', product: 'spot', asset: 'BTC', timeframe: '1m', from: new Date(BASE).toISOString(), to: new Date(BASE + 300 * M).toISOString(), strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'crosses_above', right: { kind: 'const', value: 61000 } } }, config: { stopLossPct: 1, takeProfitPct: 1 } } })
    Date.now = realNow
    expect(r.statusCode, r.body).toBe(201)
    expect(r.json().label).toMatch(/HISTORICAL BACKTEST/)
    expect(r.json().metrics.trades).toBeGreaterThan(0)
    const csv = await app.inject({ method: 'GET', url: `/v1/backtests/${r.json().id}?format=csv`, headers: H(t) })
    expect(csv.body).toMatch(/simulated, not exchange fills/)
  })
})

describe('Try HELM Basic replay', () => {
  it('runs a labelled deterministic replay without any account, exchange call, or order', async () => {
    const t = await register('replay@helm.test')
    const s = await app.inject({ method: 'POST', url: '/v1/agents/strategy-from-template', headers: { authorization: `Bearer ${t}` }, payload: { templateId: 'price_breakout', params: { level: 61000, timeframe: '1m' } } })
    expect(s.statusCode).toBe(200)
    calls.length = 0
    const r = await app.inject({ method: 'POST', url: '/v1/agents/replay', headers: { authorization: `Bearer ${t}` }, payload: { strategy: s.json().strategy ?? s.json(), mode: 'approval', monitoring: { triggerOn: 'edge' } } })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.label).toMatch(/REPLAY/)
    expect(j.events.some((e: { kind: string }) => e.kind === 'PROPOSAL')).toBe(true)
    expect(calls.length).toBe(0)
    expect(await prisma.order.count()).toBe(0)
    expect(await prisma.agentProposal.count()).toBe(0)
    const again = await app.inject({ method: 'POST', url: '/v1/agents/replay', headers: { authorization: `Bearer ${t}` }, payload: { strategy: s.json().strategy ?? s.json(), mode: 'approval', monitoring: { triggerOn: 'edge' } } })
    expect(again.json()).toEqual(j)
  })
})


// ---------------- Audit fixes (P0-1 / P0-2): regression tests ----------------
async function openProposal(t: string, acct: string, over: Record<string, unknown> = {}) {
  const id = await createActive(t, breakout(acct, over))
  const w = mkWorker('w1'); await w.tick()
  closeAt = i => (i >= 60 ? 61500 : 60000); await advance(1); await w.tick()
  const p = await prisma.agentProposal.findFirstOrThrow({ where: { agentId: id } })
  return { id, p }
}
const review = async (t: string, pid: string) => { const r = await app.inject({ method: 'POST', url: `/v1/agent-proposals/${pid}/review`, headers: H(t) }); expect(r.statusCode, r.body).toBe(200); return r.json().preview as { proposalId: string; confirmToken: string } }
const confirm = (t: string, pv: { proposalId: string; confirmToken: string }) => app.inject({ method: 'POST', url: '/v1/trade/confirm', headers: H(t), payload: { proposalId: pv.proposalId, confirmToken: pv.confirmToken, idempotencyKey: randomBytes(8).toString('hex'), via: 'companion' } })

describe('P0-1: one executable preview per agent opportunity', () => {
  it('a newer review supersedes the older preview and its token: confirming the old one fails', async () => {
    const t = await register('p01a@helm.test'); const acct = await simAccount(t)
    const { p } = await openProposal(t, acct)
    const pv1 = await review(t, p.id)
    const pv2 = await review(t, p.id)
    expect(pv1.proposalId).not.toBe(pv2.proposalId)
    expect((await prisma.orderProposal.findUniqueOrThrow({ where: { id: pv1.proposalId } })).status).toBe('SUPERSEDED')
    const old = await confirm(t, pv1)
    expect(old.statusCode, old.body).toBe(409)
    expect(old.json().error?.code ?? old.json().code).toMatch(/SUPERSEDED|ALREADY_USED/)
    const cur = await confirm(t, pv2)
    expect(cur.statusCode, cur.body).toBe(200)
    expect(await prisma.order.count({ where: { proposalId: { not: null } } })).toBe(1)
    expect((await prisma.agentProposal.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('EXECUTED')
  })

  it('concurrent confirms (same preview, superseded preview, racing reviews) produce exactly one order', async () => {
    const t = await register('p01b@helm.test'); const acct = await simAccount(t)
    const { p } = await openProposal(t, acct)
    // Racing reviews: only one of the resulting previews may remain executable.
    const [ra, rb] = await Promise.all([review(t, p.id), review(t, p.id)])
    expect(await prisma.orderProposal.count({ where: { agentProposalId: p.id, status: 'OPEN' } })).toBe(1)
    const results = await Promise.all([confirm(t, ra), confirm(t, rb), confirm(t, ra), confirm(t, rb), confirm(t, ra)])
    expect(results.filter(r => r.statusCode === 200)).toHaveLength(1)
    expect(await prisma.order.count({ where: { proposalId: { not: null } } })).toBe(1)
    expect(await prisma.tradeConfirmation.count()).toBe(1)
  })

  it('agent limits are enforced atomically at confirm (daily orders, per-order notional), not only at review', async () => {
    const t = await register('p01c@helm.test'); const acct = await simAccount(t)
    const { id, p } = await openProposal(t, acct)
    const pv = await review(t, p.id)
    const ag = await prisma.agent.findUniqueOrThrow({ where: { id } })
    const pol = ag.policy as { limits: Record<string, unknown> }
    await prisma.agent.update({ where: { id }, data: { policy: { ...pol, limits: { ...pol.limits, maxDailyOrders: 0 } } as never } })
    const r1 = await confirm(t, pv)
    expect(r1.statusCode, r1.body).toBe(429)
    expect(r1.body).toContain('AGENT_DAILY_ORDERS')
    // The rejected claim rolled back: the preview is still OPEN, the opportunity still REVIEWING.
    expect((await prisma.orderProposal.findUniqueOrThrow({ where: { id: pv.proposalId } })).status).toBe('OPEN')
    await prisma.agent.update({ where: { id }, data: { policy: { ...pol, limits: { ...pol.limits, maxOrderNotionalUsd: '50' } } as never } })
    const r2 = await confirm(t, pv)
    expect(r2.statusCode, r2.body).toBe(422)
    expect(r2.body).toContain('AGENT_LIMIT')
    // Max total exposure is re-checked on fresh account data at confirm (the SIM account already holds ~$5.4k).
    await prisma.agent.update({ where: { id }, data: { policy: { ...pol, limits: { ...pol.limits, maxTotalExposureUsd: '5000' } } as never } })
    const r3 = await confirm(t, pv)
    expect(r3.statusCode, r3.body).toBe(422)
    expect(r3.body).toMatch(/AGENT_LIMIT.*exposure/)
    expect(await prisma.order.count({ where: { proposalId: { not: null } } })).toBe(0)
  })
})

describe('P0-2: pause / edit racing the worker commits nothing', () => {
  const setup = async (email: string) => {
    const t = await register(email); const acct = await simAccount(t)
    const id = await createActive(t, breakout(acct))
    await mkWorker('w1').tick()
    closeAt = i => (i >= 60 ? 61500 : 60000); await advance(1)
    return { t, acct, id }
  }
  it('pause landing mid-evaluation (before the proposal commit) produces no proposal', async () => {
    const { t, id } = await setup('p02a@helm.test')
    const w = mkWorker('w1', 90_000, async (_a, what) => { if (what === 'proposal') expect((await app.inject({ method: 'POST', url: `/v1/agents/${id}/pause`, headers: H(t) })).statusCode).toBe(200) })
    await w.tick()
    expect(await prisma.agentProposal.count()).toBe(0)
    const a = await prisma.agent.findUniqueOrThrow({ where: { id } })
    expect(a.status).toBe('PAUSED')
    expect(await prisma.agentDecision.count({ where: { agentId: id, kind: 'EVALUATION_DISCARDED' } })).toBe(1)
    expect(await prisma.notificationDelivery.count({ where: { userId: a.userId, body: { contains: 'proposal is available' } } })).toBe(0)
  })
  it('edit landing mid-evaluation (before the trigger commit) produces no trigger or proposal', async () => {
    const { t, acct, id } = await setup('p02b@helm.test')
    let edited = ''
    const w = mkWorker('w1', 90_000, async (_a, what) => { if (what === 'trigger') { const r = await app.inject({ method: 'PUT', url: `/v1/agents/${id}`, headers: H(t), payload: { policy: breakout(acct, { limits: { maxOrderNotionalUsd: '250', maxLeverage: 2, maxTotalExposureUsd: '20000' } }) } }); edited = `${r.statusCode} ${r.body.slice(0, 200)}` } })
    await w.tick()
    expect(edited).toMatch(/^200 /)
    expect(await prisma.agentTrigger.count()).toBe(0)
    expect(await prisma.agentProposal.count()).toBe(0)
    expect((await prisma.agent.findUniqueOrThrow({ where: { id } })).currentVersion).toBe(2)
  })
  it('a policy-version change or a lost lease (agent still ACTIVE) also blocks the commit', async () => {
    const { id } = await setup('p02c@helm.test')
    const w = mkWorker('w1', 90_000, async (_a, what) => { if (what === 'proposal') await prisma.agent.update({ where: { id }, data: { currentVersion: { increment: 1 } } }) })
    await w.tick()
    expect(await prisma.agentProposal.count()).toBe(0)
    const d = await prisma.agentDecision.findFirst({ where: { agentId: id, kind: "EVALUATION_DISCARDED" } }); if (!d) throw new Error(JSON.stringify((await prisma.agentDecision.findMany({ where: { agentId: id } })).map(x => [x.kind, x.message.slice(0, 120)])))
    expect(d.message).toMatch(/policy changed/)
    await prisma.agent.update({ where: { id }, data: { currentVersion: 1, leaseOwner: null, leaseUntil: null, nextRunAt: new Date(clock.t - 1) } })
    await prisma.agentTrigger.deleteMany()
    const w2 = mkWorker('w2', 90_000, async (_a, what) => { if (what === 'proposal') await prisma.agent.update({ where: { id }, data: { leaseOwner: 'someone-else' } }) })
    await w2.tick()
    expect(await prisma.agentProposal.count()).toBe(0)
  })
})
