/**
 * HELM Agent + Ask HELM multiuser load test against a LOCAL API (never hosted). Guests get HELM-SIMULATED accounts only.
 * Levels 10/25/50/100 concurrent users: sign-in, create 2 agents each (monitor + approval), Ask HELM turns,
 * cross-user isolation probes, worker evaluation latency, duplicate-proposal check, API RSS.
 * Usage: HELM_API=http://127.0.0.1:4100 HELM_LOAD_DB=postgresql://… HELM_LOAD_PID=<api pid> npx tsx scripts/agents-load.ts
 */
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { PrismaClient } from '@prisma/client'

const API = process.env.HELM_API ?? 'http://127.0.0.1:4100'
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(API)) throw new Error('local API only')
const prisma = new PrismaClient({ datasources: { db: { url: process.env.HELM_LOAD_DB! } } })
const LEVELS = (process.env.LEVELS ?? '10,25,50,100').split(',').map(Number)
const WAIT_S = Number(process.env.WAIT_S ?? 150)
type J = Record<string, any>
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]!) : null }
const rss = () => { try { const m = readFileSync(`/proc/${process.env.HELM_LOAD_PID}/status`, 'utf8').match(/VmRSS:\s+(\d+)/); return m ? Math.round(Number(m[1]) / 1024) : null } catch { return null } }

async function level(N: number) {
  const lat: Record<string, number[]> = {}; const errors: Record<string, number> = {}
  const call = async (name: string, method: string, path: string, token?: string, body?: unknown) => {
    const t0 = performance.now()
    const r = await fetch(API + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined })
    ;(lat[name] ??= []).push(performance.now() - t0)
    let json: J = {}; try { json = await r.json() } catch { /* empty */ }
    if (r.status >= 400 && !name.startsWith('probe')) errors[`${name}:${r.status}`] = (errors[`${name}:${r.status}`] ?? 0) + 1
    return { status: r.status, json }
  }
  const rssStart = rss(); const t0 = Date.now()
  const users = (await Promise.all(Array.from({ length: N }, () => call('guest', 'POST', '/v1/auth/demo', undefined, {})))).filter(r => r.status < 300).map(r => ({ token: r.json.token as string, sim: (r.json.accounts as J[]).find(a => a.provider === 'binance')?.id as string, agents: [] as string[], conv: '' }))
  await Promise.all(users.map(async u => {
    const sentinel = await call('strategy-from-template', 'POST', '/v1/agents/strategy-from-template', u.token, { templateId: 'price_threshold', params: { level: 500000, direction: 1, timeframe: '5m' } })
    const mk = async (name: string, policy: J) => {
      const c = await call('agent.create', 'POST', '/v1/agents', u.token, { name, policy }); if (c.status !== 201) return
      const a = await call('agent.activate', 'POST', `/v1/agents/${c.json.agent.id}/activate`, u.token, { approve: true, version: 1 }); if (a.status === 200) u.agents.push(c.json.agent.id)
    }
    await mk('Load sentinel', { category: 'sentinel', objective: 'market_monitoring', accountId: u.sim, instrument: { asset: 'BTC', product: 'spot' }, strategy: sentinel.json.strategy, mode: 'monitor', monitoring: { intervalSec: 30, triggerOn: 'edge' } })
    await mk('Load approval', { category: 'strategy', objective: 'trading_strategy', accountId: u.sim, instrument: { asset: 'ETH', product: 'spot' }, strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 1 } } }, mode: 'approval', action: { kind: 'entry', side: 'BUY', sizing: { type: 'notional', value: '10' }, leverage: 1 }, monitoring: { intervalSec: 30, triggerOn: 'level', maxTriggers: 1 } })
    const a1 = await call('ai.chat', 'POST', '/v1/ai/chat', u.token, { message: "What's my portfolio worth?" }); u.conv = a1.json.conversationId
    await call('ai.chat', 'POST', '/v1/ai/chat', u.token, { message: 'Alert me when ETH drops below 2500', conversationId: u.conv })
  }))
  const setupMs = Date.now() - t0
  // isolation probes: each user tries the next user's agent, conversation and agent list
  let leaks = 0, probes = 0
  await Promise.all(users.map(async (u, i) => {
    const o = users[(i + 1) % users.length]!; if (o === u) return
    for (const [m, p] of [['GET', `/v1/agents/${o.agents[0]}`], ['POST', `/v1/agents/${o.agents[0]}/pause`], ['GET', `/v1/ai/conversations/${o.conv}`]] as const) {
      probes++; const r = await call('probe', m, p, u.token, m === 'POST' ? {} : undefined); if (r.status < 400) leaks++
    }
    const mine = await call('probe.list', 'GET', '/v1/agents', u.token)
    probes++; if ((mine.json.agents ?? []).some((a: J) => o.agents.includes(a.id))) leaks++
  }))
  // worker: wait for every agent's first evaluation and every approval agent's single proposal
  const ids = users.flatMap(u => u.agents)
  const deadline = Date.now() + WAIT_S * 1000
  let evaluated = 0, proposals = 0
  while (Date.now() < deadline) {
    evaluated = await prisma.agent.count({ where: { id: { in: ids }, lastEvaluatedAt: { not: null } } })
    proposals = await prisma.agentProposal.count({ where: { agentId: { in: ids } } })
    if (evaluated === ids.length && proposals >= users.length) break
    await new Promise(r => setTimeout(r, 2000))
  }
  const agents = await prisma.agent.findMany({ where: { id: { in: ids } }, select: { id: true, activatedAt: true, lastEvaluatedAt: true } })
  const firstEval = agents.filter(a => a.activatedAt && a.lastEvaluatedAt).map(a => a.lastEvaluatedAt!.getTime() - a.activatedAt!.getTime())
  const perAgent = await prisma.agentProposal.groupBy({ by: ['agentId'], where: { agentId: { in: ids } }, _count: true })
  const dupes = perAgent.filter(g => g._count > 1).length
  const orders = await prisma.order.count({ where: { userId: { in: (await prisma.agent.findMany({ where: { id: { in: ids } }, select: { userId: true } })).map(a => a.userId) } } })
  const evals = await prisma.agentEvaluation.count({ where: { agentId: { in: ids } } })
  const res = {
    users: N, signedIn: users.length, agentsActive: ids.length, setupMs, rssMbStart: rssStart, rssMbEnd: rss(),
    agentsEvaluated: evaluated, firstEvaluationMs: { p50: pct(firstEval, 0.5), p95: pct(firstEval, 0.95), max: pct(firstEval, 1) },
    evaluationsStored: evals, proposals, duplicateProposalAgents: dupes, ordersPlaced: orders,
    isolation: { probes, leaks }, latencyMs: Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95) }])), errors,
  }
  console.log(JSON.stringify({ level: N, signedIn: res.signedIn, agents: ids.length, evaluated, proposals, dupes, orders, leaks, firstEval: res.firstEvaluationMs, rss: [res.rssMbStart, res.rssMbEnd], errors }))
  // archive this level's agents so the next level measures fresh load
  await Promise.all(users.map(async u => { for (const id of u.agents) { await call('cleanup', 'POST', `/v1/agents/${id}/pause`, u.token, {}); await call('cleanup', 'POST', `/v1/agents/${id}/archive`, u.token, {}) } }))
  return res
}

const out: J[] = []
for (const n of LEVELS) out.push(await level(n))
mkdirSync('evidence/agents', { recursive: true })
writeFileSync('evidence/agents/load-results.json', JSON.stringify({ at: new Date().toISOString(), api: API, worker: 'inline (one process, batch 25, perUser 3, concurrency 4, tick 5 s)', levels: out }, null, 2))
await prisma.$disconnect()
