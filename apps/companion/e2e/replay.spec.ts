import { expect, test } from '@playwright/test'
import { settle, shot, watchErrors } from './helpers'

/** Try HELM Basic: landing → guest → agent replay → proposal → confirm in replay sandbox → history. No keys, no exchange. */
test('Try HELM Basic replay: configure, monitor, proposal, confirm in sandbox, history', async ({ page }) => {
  test.setTimeout(120_000)
  const errs = watchErrors(page)
  await page.goto('/')
  await page.getByTestId('try-basic-replay').click()
  await page.waitForURL('**/agents/replay')
  await settle(page, 800)
  await expect(page.getByTestId('replay-label')).toContainText(/REPLAY/)
  await page.getByTestId('replay-start').click()
  await expect(page.getByTestId('replay-status')).toContainText(/MONITORING|AWAITING REVIEW/, { timeout: 15_000 })
  await shot(page, 'agents/replay-monitoring')
  const prop = page.getByTestId('replay-proposal')
  await expect(prop).toBeVisible({ timeout: 60_000 })
  await expect(prop).toContainText(/nothing has executed/i)
  await shot(page, 'agents/replay-proposal')
  await prop.getByTestId('replay-execute').click()
  await expect(page.getByTestId('replay-history')).toContainText(/isolated replay sandbox/, { timeout: 10_000 })
  await page.getByRole('button', { name: '12×' }).click()
  await expect(page.getByTestId('replay-history')).toContainText(/Replay finished/, { timeout: 60_000 })
  await expect(page.getByTestId('replay-history')).toContainText(/Replay position closed/)
  await shot(page, 'agents/replay-history')
  expect(errs.filter(e => !/401|Failed to load resource/.test(e))).toEqual([])
})
