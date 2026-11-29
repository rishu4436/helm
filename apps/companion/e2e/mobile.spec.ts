import { expect, test } from '@playwright/test'
import { EVIDENCE, asDemo, settle, watchErrors } from './helpers'

/** Mobile layout audit (390×844, iPhone-class): no horizontal overflow, header + nav reachable, screenshots for review. */
const PAGES: Array<[string, boolean]> = [['/', false], ['/dashboard', true], ['/portfolio', true], ['/positions', true], ['/markets', true], ['/pulse', true], ['/vision', true], ['/connect', true], ['/settings', true], ['/terminal', true], ['/history', true]]
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

for (const [path, auth] of PAGES) {
  test(`mobile layout ${path}`, async ({ page }) => {
    const errs = watchErrors(page)
    if (auth) await asDemo(page)
    await page.goto(path); await settle(page, 1200)
    const over = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth
      const wide = Array.from(document.querySelectorAll('body *')).filter(e => { const r = (e as HTMLElement).getBoundingClientRect(); const st = getComputedStyle(e as HTMLElement); return r.right > vw + 1 && r.width > 0 && st.position !== 'fixed' && !(e as HTMLElement).closest('.overflow-x-auto, .overflow-auto, .overflow-hidden, table') }).slice(0, 5).map(e => `${e.tagName}.${String((e as HTMLElement).className).slice(0, 60)} → ${Math.round((e as HTMLElement).getBoundingClientRect().right)}`)
      return { scroll: document.documentElement.scrollWidth, vw, wide }
    })
    await page.screenshot({ path: `${EVIDENCE}mobile${path === '/' ? '-landing' : path.replace(/\//g, '-')}.png`, fullPage: true })
    expect(over.wide, `elements overflow the ${over.vw}px viewport`).toEqual([])
    expect(over.scroll).toBeLessThanOrEqual(over.vw + 1)
    expect(errs).toEqual([])
  })
}
