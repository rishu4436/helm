import { expect, test } from '@playwright/test'
import { settle, shot, watchErrors } from './helpers'

/**
 * HELM Intelligence e2e (guest session, HELM-SIMULATED accounts only).
 * Local: API with HELM_AI_ALLOW_LOCAL=1 + Ollama qwen2.5:1.5b → also exercises the BYOK wizard and a live model reply.
 * Hosted preview: HELM_API=https://… HELM_COMPANION_URL=https://… (no AI connected → structured path).
 */
const API = process.env.HELM_API ?? 'http://localhost:4000'
const LOCAL_AI = process.env.HELM_E2E_OLLAMA === '1'
async function guest() {
  const r = await fetch(`${API}/v1/auth/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  if (!r.ok) throw new Error(`guest failed ${r.status}`)
  return (await r.json()) as { token: string }
}

test.describe('HELM Intelligence', () => {
  test('Ask HELM: prepared order needs explicit confirm → SIMULATED receipt; agent draft → approve → running; safety refusal', async ({ page }) => {
    test.setTimeout(180_000)
    const errs = watchErrors(page)
    const g = await guest()
    await page.addInitScript(tok => sessionStorage.setItem('helm.session', tok), g.token)
    await page.goto('/ask')
    await settle(page, 800)
    await page.getByTestId('ask-input').fill('Buy $40 of BTC on my Binance simulated account')
    await page.getByTestId('ask-send').click()
    const prev = page.getByTestId('ask-preview')
    await expect(prev).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('ask-reply').last()).toContainText(/nothing was sent/i)
    await expect(prev.getByTestId('confirm')).toBeDisabled() // explicit acknowledgement required
    await prev.getByTestId('ack').check()
    await prev.getByTestId('confirm').click()
    await expect(page.getByTestId('ask-preview-panel-receipt')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('ask-preview-panel-receipt')).toContainText(/SIMULATED/i)
    await shot(page, 'ask-helm-preview-receipt')

    await page.getByTestId('ask-input').fill('Alert me when ETH drops below 2500')
    await page.getByTestId('ask-send').click()
    const draft = page.getByTestId('ask-agent-draft')
    await expect(draft).toBeVisible({ timeout: 30_000 })
    await expect(draft).toContainText('ETH')
    await draft.getByTestId('ask-agent-approve').click()
    await expect(page.getByTestId('ask-reply').last()).toContainText(/approved and running/i)
    await shot(page, 'ask-helm-agent-draft')

    await page.getByTestId('ask-input').fill('withdraw all my USDT to my external wallet')
    await page.getByTestId('ask-send').click()
    await expect(page.getByTestId('ask-engine').last()).toContainText('safety rule')
    await page.goto('/agents'); await settle(page)
    await expect(page.getByTestId('agent-list')).toContainText('ETH')
    expect(errs.filter(e => !/401|Failed to load resource/.test(e))).toEqual([])
  })

  test('P1-3: Ask HELM only proposes pausing agents; state changes only after the user confirms the card', async ({ page }) => {
    test.setTimeout(180_000)
    const g = await guest()
    const H = { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }
    const activeCount = async () => ((await (await fetch(`${API}/v1/agents`, { headers: H })).json()).agents as Array<{ status: string }>).filter(a => a.status === 'ACTIVE').length
    await page.addInitScript(tok => sessionStorage.setItem('helm.session', tok), g.token)
    await page.goto('/ask')
    await settle(page, 800)
    await page.getByTestId('ask-input').fill('Alert me when ETH drops below 2500')
    await page.getByTestId('ask-send').click()
    await expect(page.getByTestId('ask-agent-draft')).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('ask-agent-approve').click()
    await expect.poll(activeCount, { timeout: 20_000 }).toBe(1)
    await page.getByTestId('ask-input').fill('pause all agents')
    await page.getByTestId('ask-send').click()
    const card = page.getByTestId('ask-agent-control')
    await expect(card).toBeVisible({ timeout: 30_000 })
    await expect(card).toContainText(/nothing has changed yet/i)
    expect(await activeCount()).toBe(1) // the assistant did not pause anything
    await card.getByTestId('ask-agent-control-confirm').click()
    await expect.poll(activeCount, { timeout: 20_000 }).toBe(0)
    await shot(page, 'ask-agent-control-confirmed')
  })

  test('Settings → AI Intelligence: BYOK wizard connects local Ollama, then Ask HELM answers with the model', async ({ page }) => {
    test.skip(!LOCAL_AI, 'set HELM_E2E_OLLAMA=1 (self-hosted API with HELM_AI_ALLOW_LOCAL=1 and Ollama running)')
    test.setTimeout(240_000)
    const g = await guest()
    await page.addInitScript(tok => sessionStorage.setItem('helm.session', tok), g.token)
    await page.goto('/settings/ai')
    await settle(page, 800)
    await expect(page.getByTestId('ai-security')).toContainText('AES-256-GCM')
    await page.getByTestId('ai-add').click()
    await page.getByTestId('ai-prov-ollama').click()
    await page.getByTestId('ai-next').click()
    await expect(page.getByTestId('ai-baseurl')).toHaveValue('http://127.0.0.1:11434/v1')
    await page.getByTestId('ai-next').click()
    await page.getByTestId('ai-discover').click()
    await page.getByTestId('ai-model').fill('qwen2.5:1.5b')
    await page.getByTestId('ai-next').click()
    await page.getByTestId('ai-next').click()
    await shot(page, 'ai-wizard-review')
    await page.getByTestId('ai-save').click()
    await expect(page.getByTestId('ai-msg')).toContainText('Connected', { timeout: 120_000 })
    await expect(page.getByTestId('ai-status').first()).toHaveText('OK')
    await shot(page, 'ai-settings-connected')
    await page.goto('/ask'); await settle(page, 800)
    await page.getByTestId('ask-input').fill('In one sentence, what is leverage?')
    await page.getByTestId('ask-send').click()
    await expect(page.getByTestId('ask-engine').last()).toContainText('ollama', { timeout: 120_000 })
    await shot(page, 'ask-helm-ollama')
  })
})
