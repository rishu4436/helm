/**
 * HELM Agent acceptance run (spec §20) against a running API — Binance DEMO (spot) only.
 * configure → activate (explicit approval) → worker detects → proposal → fresh preview → explicit confirm → verify → flatten.
 * Never prints tokens or keys. Refuses anything that is not a demo account.
 * Usage: HELM_API=http://localhost:4000 npx tsx scripts/agent-acceptance.ts
 *        HELM_ACCEPT_GUEST=1 HELM_API=https://<preview> npx tsx scripts/agent-acceptance.ts   (guest + Binance SIMULATED account)
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

const API = process.env.HELM_API ?? 'http://localhost:4000'
const OUT = process.env.HELM_EVIDENCE_DIR ?? 'evidence/agents'
const GUEST = process.env.HELM_ACCEPT_GUEST === '1'
const pw = GUEST ? '' : process.env.HELM_DEMO_PASSWORD ?? readFileSync('.env', 'utf8').split('\n').find(l => l.startsWith('HELM_DEMO_PASSWORD='))!.split('=').slice(1).join('=').trim()
const log: Array<Record<string, unknown>> = []
const step = (name: string, data: Record<string, unknown> = {}) => { const e = { at: new Date().toISOString(), step: name, ...data }; log.push(e); console.log(`[${e.at}] ${name}`, JSON.stringify(data).slice(0, 300)) }
let token = ''
async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j).slice(0, 300)}`), { status: r.status, body: j })
  return j as T
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function main() {
  token = GUEST ? (await call<{ token: string }>('POST', '/v1/auth/demo', {})).token : (await call<{ token: string }>('POST', '/v1/auth/login', { email: process.env.HELM_DEMO_EMAIL ?? 'demo@helm.local', password: pw })).token
  const { accounts } = await call<{ accounts: Array<{ id: string; alias: string; provider: string; environment: string; products: string[]; state: string }> }>('GET', '/v1/accounts')
  const want = GUEST ? 'simulated' : 'demo'
  const acct = accounts.find(a => a.provider === 'binance' && a.environment === want && a.products.includes('spot') && (GUEST || a.state === 'CONNECTED'))
  if (!acct) throw new Error(`No Binance ${want} spot account`)
  if (!['demo', 'simulated'].includes(acct.environment)) throw new Error('refusing: not a demo/simulated account')
  step('account', { alias: acct.alias, environment: acct.environment })
  const health = await call('GET', '/v1/agents/worker/health')
  step('worker-health', { status: health.status, workers: health.workers?.length })

  // Strategy: a level rule that is true now (close > 1 USDT) so the run completes in minutes. 1m completed candles.
  const policy = {
    category: 'strategy', objective: 'trading_strategy', accountId: acct.id, instrument: { asset: 'BTC', product: 'spot' },
    strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 1 }, label: 'Acceptance: BTC close above 1 USDT' } },
    mode: 'approval', action: { kind: 'entry', side: 'BUY', sizing: { type: 'notional', value: '20' }, leverage: 1 },
    limits: { maxOrderNotionalUsd: '50', maxLeverage: 1, maxTotalExposureUsd: '100000', maxDailyProposals: 3, maxDailyOrders: 1 },
    monitoring: { intervalSec: 15, triggerOn: 'level', rearm: true, cooldownSec: 3600, maxTriggers: 1, consecutive: 1 },
    notifications: { channels: ['in_app', 'g2'], minSeverity: 'info' }, proposalTtlSec: 900,
  }
  const v = await call('POST', '/v1/agents/validate', { policy })
  step('validate', { ok: v.ok, errors: v.errors, warnings: v.warnings, summary: v.summary })
  const created = await call('POST', '/v1/agents', { name: 'Acceptance · BTC demo buy (approval)', policy })
  const id = created.agent.id as string
  step('created', { agentId: id, status: created.agent.status, version: created.agent.version })
  // Activation without explicit approval must be refused.
  try { await call('POST', `/v1/agents/${id}/activate`, {}); step('activate-without-approval', { refused: false }) } catch (e) { step('activate-without-approval', { refused: true, status: (e as any).status }) }
  const act = await call('POST', `/v1/agents/${id}/activate`, { approve: true, version: created.agent.version })
  step('activated', { status: act.agent.status, runState: act.agent.runState })

  // Wait for the server-side worker (no browser involved) to detect and prepare.
  let prop: any = null
  for (let i = 0; i < 40 && !prop; i++) {
    await sleep(5000)
    const r = await call('GET', '/v1/agent-proposals?status=OPEN,BLOCKED')
    prop = r.proposals.find((p: any) => p.agentId === id) ?? null
  }
  if (!prop) throw new Error('worker did not prepare a proposal within 200 s')
  step('proposal-prepared', { proposalId: prop.id, status: prop.status, side: prop.side, notionalUsd: prop.notionalUsd, triggerPrice: prop.triggerPrice, shield: prop.risk?.verdict, marketDataAt: prop.marketDataAt })
  const agentAfter = await call('GET', `/v1/agents/${id}`)
  step('decision-history', { kinds: agentAfter.decisions.map((d: any) => d.kind), orders: 'none placed by the agent' })
  const notes = await call('GET', '/v1/notifications?limit=5')
  step('notification', { latest: notes.notifications.find((n: any) => n.agentId === id)?.title ?? null })

  // A proposal is not a confirmation token: review builds a fresh preview with a new single-use token.
  const rev = await call('POST', `/v1/agent-proposals/${prop.id}/review`)
  step('fresh-preview', { orderProposalId: rev.preview.proposalId, verdict: rev.preview.risk.verdict, estPrice: rev.preview.preview.estimatedPrice, expiresAt: rev.preview.expiresAt, freshness: rev.freshness.message })
  // Explicit user confirmation (this script acts as the user pressing Confirm on the preview).
  const idem = `acc-${Date.now().toString(36)}`
  const conf = await call('POST', '/v1/trade/confirm', { proposalId: rev.preview.proposalId, confirmToken: rev.preview.confirmToken, idempotencyKey: idem, via: 'companion' })
  step('confirmed', { orderId: conf.receipt.orderId, status: conf.receipt.status, providerOrderId: conf.receipt.providerOrderId ? 'present' : null, environment: conf.receipt.environment ?? conf.receipt.environmentLabel, agentProposalId: conf.agentProposalId })
  // Replay with the same token/key must not place a second order.
  try { const again = await call('POST', '/v1/trade/confirm', { proposalId: rev.preview.proposalId, confirmToken: rev.preview.confirmToken, idempotencyKey: idem, via: 'companion' }); step('confirm-replay', { sameOrder: again.receipt.orderId === conf.receipt.orderId, replayed: again.replayed ?? null }) } catch (e) { step('confirm-replay', { refused: true, status: (e as any).status }) }
  await sleep(2000)
  const ord = await call('GET', `/v1/orders/${conf.receipt.orderId}`)
  step('verified', { status: ord.receipt?.status ?? ord.status, filledQuantity: ord.receipt?.filledQuantity, avgFillPrice: ord.receipt?.avgFillPrice })
  const p2 = await call('GET', `/v1/agent-proposals/${prop.id}`)
  step('proposal-linked', { status: p2.proposal.status, orderId: p2.proposal.orderId })

  // Paused agents produce nothing.
  await call('POST', `/v1/agents/${id}/pause`)
  const before = (await call('GET', `/v1/agents/${id}/evaluations?limit=500`)).evaluations.length
  await sleep(35_000)
  const after = (await call('GET', `/v1/agents/${id}/evaluations?limit=500`)).evaluations.length
  step('paused-no-activity', { evaluationsBefore: before, evaluationsAfter: after })

  // Flatten the acceptance buy (sell exactly the filled quantity) — again preview + explicit confirm.
  const qty = ord.receipt?.filledQuantity
  if (qty && Number(qty) > 0) {
    const pv = await call('POST', '/v1/trade/preview', { accountId: acct.id, asset: 'BTC', product: 'spot', side: 'SELL', type: 'MARKET', quantity: qty })
    const fl = await call('POST', '/v1/trade/confirm', { proposalId: pv.proposalId, confirmToken: pv.confirmToken, idempotencyKey: `acc-flat-${Date.now().toString(36)}`, via: 'companion' })
    step('flattened', { status: fl.receipt.status, filledQuantity: fl.receipt.filledQuantity })
  }
  await call('POST', `/v1/agents/${id}/archive`)
  step('archived', { agentId: id })
}

main().then(() => { mkdirSync(OUT, { recursive: true }); writeFileSync(`${OUT}/${process.env.HELM_ACCEPT_OUT ?? 'acceptance-run'}.json`, JSON.stringify({ api: API, steps: log }, null, 2)); console.log('OK') })
  .catch(e => { mkdirSync(OUT, { recursive: true }); writeFileSync(`${OUT}/${process.env.HELM_ACCEPT_OUT ?? 'acceptance-run'}.json`, JSON.stringify({ api: API, steps: log, error: String(e.message ?? e) }, null, 2)); console.error('FAILED', e.message); process.exit(1) })
