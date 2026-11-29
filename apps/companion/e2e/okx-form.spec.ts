import { expect, test } from '@playwright/test'
import { settle, shot } from './helpers'

/** OKX connect form (hosted or local): Demo-key fields + Add OKX (SIMULATED). Never submits real keys, never logs in to OKX. */
const API = process.env.HELM_API ?? 'http://localhost:4000'
test('OKX connect form shows demo-key fields and adds an OKX SIMULATED account', async ({ page }) => {
  const r = await fetch(`${API}/v1/auth/demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  expect(r.ok).toBeTruthy()
  const { token } = (await r.json()) as { token: string }
  await page.addInitScript(tok => sessionStorage.setItem('helm.session', tok), token)
  await page.goto('/connect'); await settle(page, 800)
  await page.getByTestId('provider-okx').click()
  for (const l of ['Demo API key', 'Demo API secret', /API passphrase/]) await expect(page.getByText(l).first()).toBeVisible()
  await expect(page.getByText(/Access restricted by the exchange/)).toHaveCount(0)
  await expect(page.getByTestId('sim-okx')).toBeVisible()
  await shot(page, 'okx-form')
  await page.getByTestId('sim-okx').click()
  await expect(page.getByText(/labelled SIMULATED, no keys/)).toBeVisible({ timeout: 30_000 })
  await shot(page, 'okx-simulated-added')
})
