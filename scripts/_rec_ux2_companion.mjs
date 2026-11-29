// Playwright recording of the companion for the UX2 video: connect Binance Demo + Bybit Demo step by step (keys masked,
// never printed), OKX card, then approve the glasses pairing code. Usage: node scripts/_rec_ux2_companion.mjs <outdir>
import { chromium } from '@playwright/test'
import { readFileSync, mkdirSync, writeFileSync, readdirSync, renameSync } from 'node:fs'
import { execSync, spawnSync } from 'node:child_process'
const [out] = process.argv.slice(2); mkdirSync(out, { recursive: true })
const env = Object.fromEntries(readFileSync('/workspace/helm/.env', 'utf8').split('\n').filter(l => l.includes('=') && !l.startsWith('#')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]))
const { token } = await (await fetch('http://localhost:4000/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'demo@helm.local', password: env.HELM_DEMO_PASSWORD }) })).json()
const b = await chromium.launch()
const ctx = await b.newContext({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 1, recordVideo: { dir: out, size: { width: 1440, height: 810 } } })
await ctx.addInitScript(t => {
  sessionStorage.setItem('helm.session', t)
  addEventListener('DOMContentLoaded', () => {
    const st = document.createElement('style'); st.textContent = 'input.num[type=text]:not([data-testid=pair-code]){-webkit-text-security:disc}'; document.head.appendChild(st)
    const c = document.createElement('div'); c.id = '__cur'
    c.style.cssText = 'position:fixed;left:-50px;top:-50px;width:18px;height:18px;border-radius:50%;background:rgba(245,165,36,.85);box-shadow:0 0 0 3px rgba(245,165,36,.25);z-index:99999;pointer-events:none;transform:translate(-50%,-50%);transition:transform .12s'
    document.body.appendChild(c)
    addEventListener('mousemove', e => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px' }, true)
    addEventListener('mousedown', () => { c.style.transform = 'translate(-50%,-50%) scale(.7)' }, true)
    addEventListener('mouseup', () => { c.style.transform = 'translate(-50%,-50%)' }, true)
  })
}, token)
const page = await ctx.newPage(); page.setDefaultTimeout(30000)
const T0 = Date.now(); const ev = []; const mark = v => { ev.push({ t: Date.now() - T0, v }); console.log(Date.now() - T0, v) }
const errs = []; page.on('pageerror', e => errs.push(String(e).slice(0, 200)))
const wait = ms => page.waitForTimeout(ms)
const glide = async (loc, ms = 700) => { const bb = await (typeof loc === 'string' ? page.locator(loc).first() : loc).boundingBox(); if (bb) await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: Math.round(ms / 16) }) }
const click = async (loc, ms = 700) => { const l = typeof loc === 'string' ? page.locator(loc).first() : loc; await l.scrollIntoViewIfNeeded(); await glide(l, ms); await wait(150); await l.click() }
const go = async p => { await page.goto(`http://localhost:3000${p}`, { waitUntil: 'load' }); await page.waitForLoadState('networkidle').catch(() => {}); await page.locator('.animate-pulse').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {}) }
const field = label => page.locator(`label:has-text("${label}")`).locator('input,select').first()
async function connect(provider, alias, key, secret, market) {
  await click(`[data-testid=provider-${provider}]`); await wait(900); mark(`${provider}-form`)
  const a = page.locator('[data-testid=conn-alias]'); await click(a, 500); await a.fill(''); await a.pressSequentially(alias, { delay: 45 }); await wait(300)
  const k = field('Demo API key'); await click(k, 500); await k.evaluate(e => e.setAttribute('type', 'password')); await k.fill(process.env[key]); mark(`${provider}-key`); await wait(500)
  const s = field('Demo API secret'); await click(s, 400); await s.fill(process.env[secret]); mark(`${provider}-secret`); await wait(500)
  if (market) { const m = page.locator('form select').first(); await glide(m, 400); await m.selectOption(market); await wait(500) }
  await click('[data-testid=conn-submit]', 500); mark(`${provider}-verify`)
  await page.locator('[role=status]').first().waitFor({ timeout: 45000 }); mark(`${provider}-status`); await wait(2600)
}
await page.mouse.move(720, 420)
await go('/connect'); await wait(1500); mark('connect-ready')
await connect('binance', 'Binance Demo · Spot', 'BINANCE_DEMO_API_KEY', 'BINANCE_DEMO_API_SECRET', 'spot')
await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' })); await wait(900)
await connect('bybit', 'Bybit Demo · Unified', 'BYBIT_DEMO_API_KEY', 'BYBIT_DEMO_API_SECRET')
await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' })); await wait(900)
await glide('[data-testid=provider-okx]', 800); mark('okx-hover'); await wait(2500)
// "last night's" position: a tiny real Bybit Demo BTC long with no stop (opened through HELM, demo endpoint)
if (!process.env.SKIP_OPEN) { mark('open-unprotected-start'); console.log(execSync('npx tsx scripts/open-unprotected-demo.ts "Bybit Demo · Unified" 2>&1 | grep -v -i "inject\\|warn"', { cwd: '/workspace/helm', encoding: 'utf8' })); mark('open-unprotected-done') }
const conn = page.locator('h2:has-text("Connected")'); await conn.scrollIntoViewIfNeeded(); await glide(conn, 600); mark('connected-list'); await wait(2500)
await go('/devices'); await wait(1000); mark('devices-ready')
let code = ''
for (let i = 0; i < 120 && !code; i++) {
  const r = spawnSync('psql', [env.DATABASE_URL.split('?')[0], '-tAc', `select code from "DevicePairing" where "approvedAt" is null order by "createdAt" desc limit 1`], { encoding: 'utf8' }); code = (r.stdout || '').trim(); if (!code) await wait(1000)
}
mark('code-found')
const pc = page.locator('[data-testid=pair-code]'); await click(pc, 600); await pc.pressSequentially(code, { delay: 160 }); await wait(500)
await click('[data-testid=pair-approve]', 500); mark('approve-click'); await wait(4500); mark('approved')
await page.reload(); await page.waitForLoadState('networkidle').catch(() => {}); await wait(2500); mark('devices-end')
await ctx.close(); await b.close()
const vid = readdirSync(out).find(f => f.startsWith('page@') && f.endsWith('.webm')); if (vid) renameSync(`${out}/${vid}`, `${out}/connect.webm`)
writeFileSync(`${out}/connect-events.json`, JSON.stringify({ events: ev, errors: errs }, null, 1)); console.log('errors', errs)
