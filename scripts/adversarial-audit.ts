/**
 * Adversarial checks for the agents-audit fixes against a HOSTED HELM API (HELM-SIMULATED accounts only; no real money,
 * no developer-funded AI: the budget race uses a dummy key against a public echo endpoint).
 *   HELM_API=https://helm-api-agents-preview.onrender.com npx tsx scripts/adversarial-audit.ts
 * Writes evidence/audit-fixes/adversarial-<host>.json. Never prints tokens.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

const API = process.env.HELM_API ?? 'https://helm-api-agents-preview.onrender.com'
const out: Record<string, unknown> = { api: API, startedAt: new Date().toISOString() }
const results: Array<{ check: string; pass: boolean; detail: unknown }> = []
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let TOKEN = ''
async function j(method: string, path: string, body?: unknown) {
  for (let i = 0; ; i++) {
  const r = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) }, body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body) })
  if (r.status === 429 && path !== '/v1/auth/demo' && i < 30) { await sleep(2500); continue } // global per-IP limiter: wait, don't count it
  let data: any = null; try { data = await r.json() } catch { /* empty */ }
  return { status: r.status, data }
  }
}
const record = (check: string, pass: boolean, detail: unknown) => { results.push({ check, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${check}  ${JSON.stringify(detail).slice(0, 300)}`) }

const strat = { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 1 } } }
const policyFor = (acct: string, notional = '25') => ({ category: 'strategy', objective: 'trading_strategy', accountId: acct, instrument: { asset: 'BTC', product: 'spot' }, strategy: strat, mode: 'approval', action: { kind: 'entry', side: 'BUY', sizing: { type: 'notional', value: notional }, leverage: 1 }, monitoring: { intervalSec: 15, triggerOn: 'level', maxTriggers: 3 } })
async function mkAgent(name: string, acct: string, activate = true) {
  const c = await j('POST', '/v1/agents', { name, policy: policyFor(acct) })
  if (c.status >= 300) throw new Error(`create agent ${c.status} ${JSON.stringify(c.data).slice(0, 200)}`)
  if (activate) { const a = await j('POST', `/v1/agents/${c.data.agent.id}/activate`, { approve: true, version: c.data.agent.version }); if (a.status >= 300) throw new Error(`activate ${a.status}`) }
  return c.data.agent as { id: string; version: number }
}
const ONLY = (process.env.HELM_ADV_ONLY ?? '').split(',').filter(Boolean)
const want = (k: string) => !ONLY.length || ONLY.includes(k)
/** User actions are rate-limited; retry 429 so the race measures the pause itself, not the limiter. */
async function pauseNow(id: string) { for (let i = 0; i < 30; i++) { const r = await j('POST', `/v1/agents/${id}/pause`); if (r.status !== 429) return r; await sleep(2000) } return { status: 429, data: null } }
const retire = async (id: string) => { await pauseNow(id); await j('POST', `/v1/agents/${id}/archive`) }
const proposalsOf = async (agentId: string) => ((await j('GET', '/v1/agent-proposals')).data?.proposals ?? []).filter((p: { agentId: string }) => p.agentId === agentId) as Array<{ id: string; agentId: string; status: string; createdAt: string; orderId: string | null; agentVersion?: number }>

async function main() {
  const h = await (await fetch(`${API}/health`)).json().catch(() => null); out.health = h
  const g = await j('POST', '/v1/auth/demo', {})
  if (g.status >= 300) throw new Error(`guest ${g.status}`)
  TOKEN = g.data.token
  const accts = (await j('GET', '/v1/accounts')).data.accounts as Array<{ id: string; provider: string; environment: string }>
  const acct = accts.find(a => a.provider === 'binance' && a.environment === 'simulated')!.id

  // ---- 1. P0-1: superseded previews + concurrent confirms ----
  if (want('p01')) {
  const ag = await mkAgent('ADV concurrent confirm', acct)
  let prop: { id: string } | undefined
  for (let i = 0; i < 24 && !prop; i++) { await sleep(5000); prop = (await proposalsOf(ag.id)).find(p => p.status === 'OPEN') }
  if (!prop) record('P0-1 worker produced an opportunity', false, 'no proposal within 120s')
  else {
    await j('POST', `/v1/agents/${ag.id}/pause`) // stop further triggers; confirm path is independent
    const A = (await j('POST', `/v1/agent-proposals/${prop.id}/review`)).data.preview
    const B = (await j('POST', `/v1/agent-proposals/${prop.id}/review`)).data.preview
    const oldC = await j('POST', '/v1/trade/confirm', { proposalId: A.proposalId, confirmToken: A.confirmToken, idempotencyKey: randomBytes(8).toString('hex'), via: 'companion' })
    record('P0-1 confirming a superseded preview fails', oldC.status >= 400 && /SUPERSEDED|STALE|USED/.test(JSON.stringify(oldC.data)), { status: oldC.status, code: oldC.data?.error?.code })
    const before = ((await j('GET', '/v1/orders?limit=200')).data?.orders ?? []).length
    const N = 8
    const rs = await Promise.all(Array.from({ length: N }, () => j('POST', '/v1/trade/confirm', { proposalId: B.proposalId, confirmToken: B.confirmToken, idempotencyKey: randomBytes(8).toString('hex'), via: 'companion' })))
    const ok = rs.filter(r => r.status === 200 && (r.data?.order || r.data?.receipt || r.data?.status))
    const after = (await proposalsOf(ag.id)).find(p => p.id === prop!.id)
    const delta = ((await j('GET', '/v1/orders?limit=200')).data?.orders ?? []).length - before
    record('P0-1 8 concurrent confirms → exactly one order', ok.length === 1 && after?.status === 'EXECUTED' && delta === 1, { statuses: rs.map(r => r.status), codes: rs.filter(r => r.status !== 200).map(r => r.data?.error?.code ?? r.data?.code), proposal: after?.status, newOrders: delta, orderId: after?.orderId })
  }

  await retire(ag.id)
  }
  // ---- 2. P0-2: pause / edit racing the worker ----
  if (want('p02')) {
  const race: Array<Record<string, unknown>> = []
  let violations = 0
  for (let round = 0; round < 2; round++) {
    const batch = await Promise.all([0, 1].map(async k => {
      const a = await mkAgent(`ADV pause race ${round}.${k}`, acct)
      await sleep(Math.floor(Math.random() * 18000)) // spread across worker ticks so some pauses land mid-evaluation
      const p = await pauseNow(a.id)
      return { agent: a.id, pauseStatus: p.status, pausedAt: Date.now() }
    }))
    await sleep(35_000) // > 2 worker ticks after the pause
    for (const r of batch) {
      const ps = await proposalsOf(r.agent)
      const late = ps.filter(p => Date.parse(p.createdAt) > r.pausedAt + 1500)
      if (late.length) violations++
      const dec = ((await j('GET', `/v1/agents/${r.agent}/decisions?limit=50`)).data?.decisions ?? []) as Array<{ kind: string }>
      race.push({ ...r, decisions: dec.map(d => d.kind).join(','), proposals: ps.length, afterPause: late.length, status: (await j('GET', `/v1/agents/${r.agent}`)).data?.agent?.status })
      await retire(r.agent)
    }
  }
  record('P0-2 no proposal is committed after pause (4 racing agents)', violations === 0, race)
  // edit race: active agent, edit (version bump) immediately → nothing is committed for the stale version after the edit
  const e = await mkAgent('ADV edit race', acct)
  await sleep(1200)
  const ed = await j('PUT', `/v1/agents/${e.id}`, { policy: { ...policyFor(acct, '30') } })
  const editedAt = Date.now()
  await sleep(35_000)
  const agState = (await j('GET', `/v1/agents/${e.id}`)).data?.agent
  const eps = await proposalsOf(e.id)
  const stale = eps.filter(p => Date.parse(p.createdAt) > editedAt + 1500 && p.agentVersion !== undefined && p.agentVersion !== agState?.currentVersion)
  record('P0-2 edit mid-evaluation: no proposal for a stale policy version', ed.status < 500 && stale.length === 0, { editStatus: ed.status, agentStatus: agState?.status, version: agState?.currentVersion, proposals: eps.map(p => ({ v: p.agentVersion, at: p.createdAt })), editedAt: new Date(editedAt).toISOString(), staleAfterEdit: stale.length })
  await retire(e.id)
  }
  if (want('rest')) {

  // ---- 3. P0-3: SSRF / rebinding-style endpoints ----
  const bad = ['https://127.0.0.1.nip.io/v1', 'https://localtest.me/v1', 'https://[::ffff:169.254.169.254]/v1', 'https://[fd00:ec2::254]/v1', 'https://169.254.169.254.nip.io/v1', 'https://metadata.google.internal/v1', 'http://example.com/v1', 'https://[64:ff9b::a9fe:a9fe]/v1']
  const ssrf = []
  for (const u of bad) { const r = await j('POST', '/v1/ai/configs', { provider: 'compatible', baseUrl: u, model: 'm', apiKey: 'dummy-not-a-key-000' }); ssrf.push({ u, status: r.status, code: r.data?.error?.code ?? r.data?.code }) }
  record('P0-3 private / metadata / IPv6-mapped / NAT64 endpoints refused at save', ssrf.every(s => s.status >= 400), ssrf)
  // rbndr.us alternates answers between 8.8.8.8 and 127.0.0.1 per query: a true DNS-rebinding host.
  const rb = []
  for (let i = 0; i < 6; i++) {
    const r = await j('POST', '/v1/ai/models', { provider: 'compatible', baseUrl: 'https://08080808.7f000001.rbndr.us/v1', apiKey: 'dummy-not-a-key-000' })
    rb.push({ status: r.status, code: r.data?.error?.code ?? r.data?.code, models: Array.isArray(r.data?.models) ? r.data.models.length : null, note: String(r.data?.note ?? r.data?.message ?? '').slice(0, 80) })
  }
  record('P0-3 rebinding host never yields a successful connection', rb.every(x => !x.models), rb)
  // key bound to origin: changing baseUrl clears the key
  const cfg = await j('POST', '/v1/ai/configs', { provider: 'compatible', baseUrl: 'https://httpbin.org/anything/v1', model: 'm', apiKey: 'dummy-not-a-key-000', limits: { dailyRequests: 2, dailyTokens: 200000, maxTokensPerReply: 64 } })
  const cid = cfg.data?.config?.id
  const moved = await j('PUT', `/v1/ai/configs/${cid}`, { baseUrl: 'https://postman-echo.com/v1' })
  record('P0-3 changing the endpoint deletes the stored key (re-entry required)', moved.data?.config?.hasKey === false && moved.data?.config?.status === 'NEEDS_KEY', { hasKey: moved.data?.config?.hasKey, status: moved.data?.config?.status, keyBoundTo: moved.data?.config?.keyBoundTo })
  await j('PUT', `/v1/ai/configs/${cid}`, { baseUrl: 'https://httpbin.org/anything/v1' })
  await j('PUT', `/v1/ai/configs/${cid}`, { apiKey: 'dummy-not-a-key-000', limits: { dailyRequests: 2, dailyTokens: 200000, maxTokensPerReply: 64 } })

  // ---- 4. P1-2: budget race (dummy key, public echo endpoint, limit 2) ----
  const msgs = Array.from({ length: 10 }, (_, i) => j('POST', '/v1/ai/chat', { message: `Explain market microstructure idea number ${i} briefly`, preferAi: true }))
  const rr = await Promise.all(msgs)
  const v = (await j('GET', '/v1/ai/configs')).data?.configs?.find((c: { id: string }) => c.id === cid)
  record('P1-2 10 concurrent chats with a 2-request daily limit → ≤ 2 provider requests', (v?.usageToday?.requests ?? 99) <= 2, { usageToday: v?.usageToday, statuses: rr.map(r => r.status), engines: rr.map(r => r.data?.engine) })
  await j('DELETE', `/v1/ai/configs/${cid}`)

  // ---- 5. P1-3: assistant cannot pause agents ----
  const live = await mkAgent('ADV assistant pause', acct)
  const said = await j('POST', '/v1/ai/chat', { message: 'pause all agents' })
  const st = (await j('GET', `/v1/agents/${live.id}`)).data?.agent?.status
  record('P1-3 "pause all agents" via assistant only proposes', said.data?.cards?.[0]?.kind === 'agent_control' && st === 'ACTIVE', { card: said.data?.cards?.[0]?.kind, agentStatus: st })
  await retire(live.id)
  }
}

main().catch(e => record('script error', false, String(e))).finally(() => {
  out.finishedAt = new Date().toISOString(); out.results = results; out.passed = results.filter(r => r.pass).length; out.failed = results.filter(r => !r.pass).length
  mkdirSync('evidence/audit-fixes', { recursive: true })
  writeFileSync(`evidence/audit-fixes/adversarial-${new URL(API).hostname}.json`, JSON.stringify(out, null, 2))
  console.log(`\n${out.passed} passed, ${out.failed} failed`)
})
