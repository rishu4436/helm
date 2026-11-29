/** Prepare the demo user's state before a simulator flow (local only). Usage: tsx scripts/sim-prep.ts <defaults|reset-onboarding|unprotected-sim|flat-sim>... */
import { randomUUID } from 'node:crypto'
import { demoSession } from './demo-session'
const s = await demoSession()
for (const step of process.argv.slice(2)) {
  if (step === 'defaults') console.log(step, (await s.call('PUT', '/v1/preferences', { privacy: false, mode: 'beginner', homeMode: 'auto', alertSensitivity: 'normal', onboarding: { completedAt: new Date().toISOString() } })).status)
  if (step === 'reset-marks') { const me = (await s.call('GET', '/v1/me')).body; const n = await s.prisma.activityMark.deleteMany({ where: { userId: me.user?.id ?? me.id } }); console.log(step, n.count) }
  if (step === 'reset-onboarding') console.log(step, (await s.call('PUT', '/v1/preferences', { onboarding: { completedAt: null, skippedAt: null, stage: null } })).status)
  if (step === 'unprotected-sim' || step === 'flat-sim') {
    const accts = (await s.call('GET', '/v1/accounts')).body.accounts as Array<{ id: string; alias: string; environment: string }>
    const sim = accts.find(a => /Bybit/.test(a.alias) && /SIM/i.test(a.alias))
    if (!sim) throw new Error('no Bybit · SIM account')
    const pf = (await s.call('GET', '/v1/portfolio')).body.portfolio
    const open = (pf.positions ?? []).filter((p: any) => p.accountId === sim.id)
    console.log('sim positions before', open.map((p: any) => `${p.instrumentId} ${p.side} ${p.quantity}`))
    if (step === 'flat-sim') for (const p of open) {
      const pv = await s.call('POST', '/v1/trade/preview', { accountId: sim.id, instrumentId: p.instrumentId, side: p.side === 'LONG' ? 'SELL' : 'BUY', quantity: String(p.quantity), reduceOnly: true })
      const cf = await s.call('POST', '/v1/trade/confirm', { proposalId: pv.body.proposalId, confirmToken: pv.body.confirmToken, idempotencyKey: randomUUID(), via: 'companion' })
      console.log('closed (reduce-only, SIMULATED)', p.instrumentId, pv.status, cf.status, cf.body.receipt?.status)
    }
    if (step === 'unprotected-sim' && !open.length) {
      const pv = await s.call('POST', '/v1/trade/preview', { accountId: sim.id, asset: 'BTC', product: 'perp', side: 'BUY', notional: '120', leverage: '2' })
      const cf = await s.call('POST', '/v1/trade/confirm', { proposalId: pv.body.proposalId, confirmToken: pv.body.confirmToken, idempotencyKey: randomUUID(), via: 'companion' })
      console.log('opened SIMULATED BTC long without a stop on', sim.alias, cf.status, cf.body.receipt?.status, cf.body.receipt?.environment)
    }
  }
}
await s.close()
