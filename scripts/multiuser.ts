/**
 * Phase 11 — 25 concurrent guests + race tests against a LOCAL HELM API (never hosted).
 * Every guest gets HELM-simulated accounts only (nothing reaches any exchange).
 * Usage: HELM_API=http://127.0.0.1:4100 npx tsx scripts/multiuser.ts
 * Writes evidence/ux-v2/multiuser-results.json
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const API = process.env.HELM_API ?? 'http://127.0.0.1:4100'
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(API)) throw new Error('multiuser test runs against a local API only')
const N = Number(process.env.GUESTS ?? 25)
type J = Record<string, any>
const lat: Record<string, number[]> = {}
async function call(name: string, method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; json: J }> {
  const t0 = performance.now()
  const r = await fetch(API + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  ;(lat[name] ??= []).push(performance.now() - t0)
  let json: J = {}
  try { json = await r.json() } catch { /* empty */ }
  return { status: r.status, json }
}
const checks: Array<{ name: string; result: 'PASS' | 'FAIL'; detail: string }> = []
const check = (name: string, ok: boolean, detail: string) => { checks.push({ name, result: ok ? 'PASS' : 'FAIL', detail }); console.log(ok ? 'PASS' : 'FAIL', name, '—', detail) }
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0) }

async function main() {
  const started = new Date()
  // 1. 25 guests sign in at the same moment
  const t0 = performance.now()
  const guests = await Promise.all(Array.from({ length: N }, () => call('auth.demo', 'POST', '/v1/auth/demo', undefined, {})))
  const ok = guests.filter(g => g.status === 201)
  check('25 concurrent guest sign-ins', ok.length === N, `${ok.length}/${N} created in ${Math.round(performance.now() - t0)} ms; failed provisioning: ${ok.reduce((n, g) => n + (g.json.failed?.length ?? 0), 0)}`)
  const G = ok.map(g => ({ token: g.json.token as string, userId: g.json.user.id as string, accounts: (g.json.accounts as J[]).map(a => a.accountId ?? a.id) as string[] }))
  check('guest user ids unique', new Set(G.map(g => g.userId)).size === G.length, `${new Set(G.map(g => g.userId)).size} distinct`)
  check('guest sessions unique', new Set(G.map(g => g.token)).size === G.length, 'tokens distinct (values not recorded)')

  // 2. every guest reads portfolio/activity/prefs concurrently; data isolated
  const reads = await Promise.all(G.map(async g => {
    const [pf, act, acc] = await Promise.all([call('portfolio', 'GET', '/v1/portfolio', g.token), call('activity', 'GET', '/v1/activity', g.token), call('accounts', 'GET', '/v1/accounts', g.token)])
    return { g, pf, act, acc }
  }))
  check('concurrent portfolio/activity/accounts reads', reads.every(r => r.pf.status === 200 && r.act.status === 200 && r.acc.status === 200), `${reads.filter(r => r.pf.status === 200 && r.act.status === 200 && r.acc.status === 200).length}/${G.length} guests all 200`)
  const leak = reads.filter(r => (r.acc.json.accounts as J[] ?? []).some(a => !r.g.accounts.includes(a.id ?? a.accountId)))
  check('no cross-guest account leakage', leak.length === 0, `${leak.length} guests saw an account they do not own`)

  // 3. preferences written concurrently stay per-user
  await Promise.all(G.map((g, i) => call('prefs.put', 'PUT', '/v1/preferences', g.token, { recentSizes: [String(10 + i)] })))
  const back = await Promise.all(G.map(g => call('prefs.get', 'GET', '/v1/preferences', g.token)))
  check('concurrent preference writes isolated', back.every((b, i) => b.json.preferences?.recentSizes?.[0] === String(10 + i)), `${back.filter((b, i) => b.json.preferences?.recentSizes?.[0] === String(10 + i)).length}/${G.length} read their own value`)

  // 4. every guest previews + confirms a $20 simulated BTC buy at the same time
  const trades = await Promise.all(G.map(async g => {
    const pv = await call('trade.preview', 'POST', '/v1/trade/preview', g.token, { accountId: g.accounts[0], asset: 'BTC', product: 'spot', side: 'BUY', notional: '20' })
    if (pv.status !== 200) return { g, pv, cf: null as null | { status: number; json: J } }
    const cf = await call('trade.confirm', 'POST', '/v1/trade/confirm', g.token, { proposalId: pv.json.proposalId, confirmToken: pv.json.confirmToken, idempotencyKey: randomUUID(), via: 'companion' })
    return { g, pv, cf }
  }))
  const filled = trades.filter(t => t.cf?.status === 200)
  check('25 concurrent preview→confirm (simulated)', filled.length === G.length, `${filled.length}/${G.length} confirmed; statuses ${[...new Set(trades.map(t => t.cf?.json.receipt?.status ?? t.pv.json.error?.code ?? t.pv.status))].join(',')}`)
  check('receipts labelled simulated, never genuine', filled.every(t => /SIM/i.test(JSON.stringify(t.cf!.json.receipt?.environment ?? t.cf!.json.receipt ?? ''))), 'every receipt carries the SIMULATED environment')

  // Races use guest 0..4
  const [a, b] = G
  // R1: same proposal confirmed twice in parallel with different idempotency keys → exactly one order
  {
    const pv = await call('trade.preview', 'POST', '/v1/trade/preview', a.token, { accountId: a.accounts[0], asset: 'BTC', product: 'spot', side: 'BUY', notional: '15' })
    const rs = await Promise.all([0, 1, 2].map(() => call('trade.confirm', 'POST', '/v1/trade/confirm', a.token, { proposalId: pv.json.proposalId, confirmToken: pv.json.confirmToken, idempotencyKey: randomUUID(), via: 'glasses' })))
    const wins = rs.filter(r => r.status === 200)
    check('race: one preview confirmed 3× in parallel (distinct keys)', wins.length === 1, `statuses ${rs.map(r => r.status).join(',')}; codes ${rs.map(r => r.json.error?.code ?? 'ok').join(',')}`)
  }
  // R2: same idempotency key replayed in parallel → one order id
  {
    const pv = await call('trade.preview', 'POST', '/v1/trade/preview', a.token, { accountId: a.accounts[0], asset: 'BTC', product: 'spot', side: 'BUY', notional: '15' })
    const key = randomUUID()
    const rs = await Promise.all([0, 1, 2].map(() => call('trade.confirm', 'POST', '/v1/trade/confirm', a.token, { proposalId: pv.json.proposalId, confirmToken: pv.json.confirmToken, idempotencyKey: key, via: 'glasses' })))
    const ids = new Set(rs.filter(r => r.status === 200).map(r => r.json.receipt?.orderId))
    check('race: same idempotency key 3× in parallel', ids.size <= 1 && rs.some(r => r.status === 200), `statuses ${rs.map(r => r.status).join(',')}; distinct order ids ${ids.size}`)
  }
  // R3: another guest cannot confirm A's proposal, even with A's token value
  {
    const pv = await call('trade.preview', 'POST', '/v1/trade/preview', a.token, { accountId: a.accounts[0], asset: 'BTC', product: 'spot', side: 'BUY', notional: '15' })
    const r = await call('trade.confirm', 'POST', '/v1/trade/confirm', b.token, { proposalId: pv.json.proposalId, confirmToken: pv.json.confirmToken, idempotencyKey: randomUUID(), via: 'glasses' })
    check('cross-user confirm rejected', r.status >= 400, `status ${r.status} ${r.json.error?.code ?? ''}`)
    const r2 = await call('trade.preview', 'POST', '/v1/trade/preview', b.token, { accountId: a.accounts[0], asset: 'BTC', product: 'spot', side: 'BUY', notional: '15' })
    check('cross-user preview on foreign account rejected', r2.status >= 400, `status ${r2.status} ${r2.json.error?.code ?? ''}`)
    const r3 = await call('trade.confirm', 'POST', '/v1/trade/confirm', a.token, { proposalId: pv.json.proposalId, confirmToken: 'x'.repeat(43), idempotencyKey: randomUUID(), via: 'glasses' })
    check('wrong confirm token rejected', r3.status === 403, `status ${r3.status} ${r3.json.error?.code ?? ''}`)
  }
  // R4: concurrent ack/dismiss on the same activity item is idempotent
  {
    const act = (await call('activity', 'GET', '/v1/activity', a.token)).json
    const item = [...(act.current ?? []), ...(act.recent ?? [])].find((i: J) => i.dismissible !== false)
    if (item) {
      const rs = await Promise.all([0, 1, 2, 3].map(k => call('activity.ack', 'POST', `/v1/activity/${encodeURIComponent(item.id)}/${k % 2 ? 'dismiss' : 'ack'}`, a.token, {})))
      check('race: parallel ack+dismiss on one item', rs.every(r => r.status < 500), `statuses ${rs.map(r => r.status).join(',')}`)
    } else check('race: parallel ack+dismiss on one item', true, 'no dismissible item for this guest (skipped safely)')
  }
  // R5: unauthenticated / garbage token
  {
    const r = await call('portfolio', 'GET', '/v1/portfolio', 'not-a-session')
    check('invalid session rejected', r.status === 401, `status ${r.status}`)
  }

  const latency = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50_ms: pct(v, 0.5), p95_ms: pct(v, 0.95), max_ms: Math.round(Math.max(...v)) }]))
  const out = {
    kind: 'automated load + race test (no human participants)', api: 'local HELM API (127.0.0.1), Postgres 127.0.0.1:5444 — not hosted',
    environment: 'HELM-simulated accounts only; nothing sent to any exchange', guests: N, startedAt: started.toISOString(), finishedAt: new Date().toISOString(),
    summary: { pass: checks.filter(c => c.result === 'PASS').length, fail: checks.filter(c => c.result === 'FAIL').length }, checks, latency,
    note: 'Rate limits were scaled ×20 for this run (HELM_RATE_LIMIT_SCALE, ignored in production) because all guests share one IP; hosted per-IP limits stay at 5 guest sign-ins / 10 min.',
  }
  writeFileSync('evidence/ux-v2/multiuser-results.json', JSON.stringify(out, null, 2) + '\n')
  console.log(JSON.stringify(out.summary), latency)
  process.exit(out.summary.fail ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(2) })
