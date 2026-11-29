// Video cleanup (demo endpoints only, through HELM preview → confirm): reduce-only close the Bybit Demo BTC perp (fraction 1)
// if open, sell back today's Binance Demo spot BTC buys from the video, then cancel HELM's own resting stops. Prints no secrets.
import { randomBytes } from 'node:crypto'
import { execSync } from 'node:child_process'
import { demoSession } from './demo-session'
const s = await demoSession()
const accts = (await s.call('GET', '/v1/accounts')).body.accounts as Array<{ id: string; alias: string }>
const by = (a: string) => accts.find(x => x.alias === a)!.id
async function trade(label: string, body: Record<string, unknown>) {
  const p = await s.call('POST', '/v1/trade/preview', body)
  if (!p.body.canConfirm) { console.log(label, 'preview refused', p.status, p.body.error?.code ?? JSON.stringify(p.body.risk?.findings?.map((f: any) => f.code))); return }
  const c = await s.call('POST', '/v1/trade/confirm', { proposalId: p.body.proposalId, confirmToken: p.body.confirmToken, idempotencyKey: `vid-${randomBytes(8).toString('hex')}`, via: 'companion' })
  const r = c.body.receipt; console.log(label, r?.status, r?.side, r?.filledQuantity, '@', r?.avgFillPrice, 'orphanStops', JSON.stringify(r?.orphanCleanup ?? r?.cleanup ?? null))
}
if (!process.argv.includes('--spot-only')) await trade('Bybit perp reduce-only close', { accountId: by('Bybit Demo · Unified'), asset: 'BTC', product: 'perp', side: 'SELL', fraction: '1', reduceOnly: true })
const since = new Date(process.env.SINCE ?? Date.now() - 6 * 3600e3)
const buys = await s.prisma.order.findMany({ where: { environment: 'demo', side: 'BUY', status: 'FILLED', instrumentId: { contains: 'spot' }, createdAt: { gte: since }, accountId: by('Binance Demo · Spot') } as never })
await s.close()
for (const o of buys) console.log('sellback', o.id, execSync(`npx tsx scripts/sellback-spot.ts ${o.id} 2>&1 | grep -v -i "inject\\|warn"`, { encoding: 'utf8' }).trim())
console.log(execSync('npx tsx scripts/demo-cleanup.ts 2>&1 | grep -v -i "inject\\|warn"', { encoding: 'utf8' }).trim())
