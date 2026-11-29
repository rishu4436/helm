import { expect, test } from '@playwright/test'
import { settle, shot, watchErrors } from './helpers'

/**
 * Hosted HELM Agent smoke (preview). Guest session with HELM-SIMULATED accounts only; the server-side worker on the
 * hosted API does the monitoring. Enable with:
 *   HELM_HOSTED_SMOKE=1 HELM_COMPANION_URL=https://… HELM_API=https://… pnpm exec playwright test e2e/agents-hosted.spec.ts
 */
const hosted = process.env.HELM_HOSTED_SMOKE === '1'
const API = process.env.HELM_API ?? ''

async function guest() {
  const r = await fetch(`${API}/v1/auth/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  if (!r.ok) throw new Error(`guest failed ${r.status}`)
  const j = await r.json() as { token: string; accounts: Array<{ id: string; provider: string }> }
  return j
}
const H = (t: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${t}` })

test.describe('hosted agents', () => {
  test.skip(!hosted, 'set HELM_HOSTED_SMOKE=1')

  test('server-side agent prepares an opportunity; UI review builds a fresh preview; explicit confirm → SIMULATED receipt linked to the agent', async ({ page }) => {
    const errs = watchErrors(page)
    const g = await guest()
    const accts = await (await fetch(`${API}/v1/accounts`, { headers: H(g.token) })).json() as { accounts: Array<{ id: string; provider: string; environment: string; products: string[] }> }
    const acct = accts.accounts.find(a => a.provider === 'binance' && a.environment === 'simulated')!
    const policy = { category: 'strategy', objective: 'trading_strategy', accountId: acct.id, instrument: { asset: 'BTC', product: 'spot' },
      strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 1 } } },
      mode: 'approval', action: { kind: 'entry', side: 'BUY', sizing: { type: 'notional', value: '25' }, leverage: 1 }, monitoring: { intervalSec: 15, triggerOn: 'level', maxTriggers: 1 } }
    const c = await (await fetch(`${API}/v1/agents`, { method: 'POST', headers: H(g.token), body: JSON.stringify({ name: 'Hosted smoke agent', policy }) })).json() as { agent: { id: string; version: number } }
    await fetch(`${API}/v1/agents/${c.agent.id}/activate`, { method: 'POST', headers: H(g.token), body: JSON.stringify({ approve: true, version: c.agent.version }) })
    await page.addInitScript(tok => sessionStorage.setItem('helm.session', tok), g.token)
    await page.goto('/agents')
    await expect(page.getByTestId('open-proposals')).toBeVisible({ timeout: 90_000 })
    await settle(page, 500)
    await shot(page, 'hosted-agents-dashboard')
    await page.getByTestId('proposal-open').first().click()
    await page.getByTestId('proposal-fresh-preview').click()
    await expect(page.getByTestId('agent-preview')).toBeVisible()
    await page.getByTestId('ack').check()
    await page.getByTestId('confirm').click()
    await expect(page.getByTestId('agent-preview-receipt')).toBeVisible({ timeout: 30_000 })
    await shot(page, 'hosted-agents-receipt')
    const p = await (await fetch(`${API}/v1/agent-proposals?status=EXECUTED`, { headers: H(g.token) })).json() as { proposals: Array<{ agentId: string; orderId: string | null }> }
    expect(p.proposals.find(x => x.agentId === c.agent.id)?.orderId).toBeTruthy()
    expect(errs.filter(e => !/Failed to load resource|net::ERR/.test(e))).toEqual([])
  })

  test('wizard on the hosted preview creates and activates a Sentinel; worker evaluates it', async ({ page }) => {
    const g = await guest()
    await page.addInitScript(tok => sessionStorage.setItem('helm.session', tok), g.token)
    await page.goto('/agents/new')
    await settle(page, 500)
    await page.getByTestId('cat-sentinel').click()
    await page.getByTestId('agent-name').fill('Hosted sentinel')
    for (let i = 0; i < 6; i++) await page.getByTestId('wizard-next').click()
    await page.getByTestId('wizard-next').click()
    await expect(page.getByTestId('policy-summary')).toBeVisible()
    await page.getByTestId('save-draft').click()
    await page.getByTestId('approve-check').check()
    await page.getByTestId('activate').click()
    await page.waitForURL(/\/agents\/c/)
    await expect(page.getByTestId('trace')).toBeVisible({ timeout: 90_000 })
    await shot(page, 'hosted-agents-detail')
  })
})
