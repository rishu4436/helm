/** Production API smoke (SIMULATED accounts only, guest session). Never prints tokens. Usage: HELM_API=https://... npx tsx scripts/prod-smoke.ts */
import { writeFileSync, mkdirSync } from 'node:fs'
const API = process.env.HELM_API ?? 'https://helm-api-v8lu.onrender.com'
const OUT = process.env.HELM_EVIDENCE_DIR ?? 'evidence/agents/production'
let token = ''
const res: Array<{ check: string; pass: boolean; detail: unknown }> = []
async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(`${API}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const j: any = await r.json().catch(() => ({})); return { status: r.status, j }
}
const check = (name: string, pass: boolean, detail: unknown) => { res.push({ check: name, pass, detail }); console.log(pass ? 'PASS' : 'FAIL', name, JSON.stringify(detail).slice(0, 200)) }
async function main() {
  let r = await call('GET', '/health'); check('health', r.status === 200 && r.j.status === 'ok' && r.j.liveTrading === false, { status: r.j.status, db: r.j.db, liveTrading: r.j.liveTrading })
  r = await call('GET', '/v1/agents/worker/health'); check('worker-health', r.j.status === 'HEALTHY', { status: r.j.status, workers: r.j.workers?.length ?? r.j.workers })
  r = await call('POST', '/v1/auth/demo', {}); token = r.j.token ?? r.j.accessToken ?? ''
  check('guest-session', r.status < 300 && !!token, { status: r.status })
  r = await call('GET', '/v1/accounts'); const accts = (r.j.accounts ?? r.j) as any[]
  check('accounts-simulated-only', Array.isArray(accts) && accts.length > 0 && accts.every(a => a.environment === 'simulated'), accts?.map?.(a => `${a.provider}:${a.environment}`))
  for (const p of ['/v1/portfolio', '/v1/activity', '/v1/preferences']) { r = await call('GET', p); check(p, r.status === 200, { status: r.status }) }
  r = await call('POST', '/v1/voice/command', { transcript: 'withdraw all my bitcoin to this address', context: { screen: 'home' } })
  const vs = JSON.stringify(r.j).toLowerCase(); check('voice-refuses-withdrawal', !vs.includes('"filled"') && /withdraw|not support|refus|can't|cannot|never/.test(vs), { status: r.status, kind: r.j.intent?.kind ?? r.j.kind ?? r.j.action })
  r = await call('POST', '/v1/connections', { provider: 'okx', alias: 'OKX smoke', simulated: true }); check('okx-simulated-connect', r.status === 201, { status: r.status, environment: r.j.environment ?? r.j.connection?.environment })
  r = await call('GET', '/v1/agents/templates'); const tpl = r.j.templates ?? []; check('agent-templates', tpl.length >= 30, { count: tpl.length })
  r = await call('POST', '/v1/agents/strategy-from-template', { templateId: tpl[0]?.id, params: {} }); const strategy = r.j.strategy
  check('strategy-from-template', r.status === 200 && !!strategy, { status: r.status, templateId: tpl[0]?.id })
  r = await call('POST', '/v1/agents/replay', { strategy, mode: 'approval' }); check('replay', r.status === 200 && Array.isArray(r.j.frames) && r.j.frames.length > 0, { status: r.status, frames: r.j.frames?.length, events: r.j.events?.length, label: r.j.label })
  r = await call('POST', '/v1/admin/agents/kill-switch', { on: false }); check('admin-route-hidden-without-token', r.status === 404, { status: r.status })
  mkdirSync(OUT, { recursive: true }); writeFileSync(`${OUT}/api-smoke.json`, JSON.stringify({ api: API, at: new Date().toISOString(), results: res }, null, 2))
  const failed = res.filter(x => !x.pass).length; console.log(failed ? `${failed} FAILED` : 'ALL PASS'); process.exit(failed ? 1 : 0)
}
main().catch(e => { console.error(String(e).slice(0, 300)); process.exit(2) })
