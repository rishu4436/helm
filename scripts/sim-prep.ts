/** Prepare the demo user's state before a simulator flow (local only). Usage: tsx scripts/sim-prep.ts <defaults|reset-onboarding|unprotected-sim|flat-sim>... */
import { randomUUID } from 'node:crypto'
import { demoSession } from './demo-session'
const s = await demoSession()
for (const step of process.argv.slice(2)) {
  if (step === 'defaults') console.log(step, (await s.call('PUT', '/v1/preferences', { privacy: false, mode: 'beginner', homeMode: 'auto', alertSensitivity: 'normal', onboarding: { completedAt: new Date().toISOString() } })).status)
  if (step === 'reset-marks') { const me = (await s.call('GET', '/v1/me')).body; const n = await s.prisma.activityMark.deleteMany({ where: { userId: me.user?.id ?? me.id } }); console.log(step, n.count) }
  if (step === 'reset-onboarding') console.log(step, (await s.call('PUT', '/v1/preferences', { onboarding: { completedAt: null, skippedAt: null, stage: null } })).status)
  if (step === 'agents') {
    // Two server-side agents on HELM-SIMULATED Binance only: a monitor Sentinel and an approval-mode agent that prepares one $25 opportunity.
    const accts = (await s.call('GET', '/v1/accounts')).body.accounts as Array<{ id: string; alias: string; environment: string; provider: string }>
    const sim = accts.find(a => a.provider === 'binance' && a.environment === 'simulated')
    if (!sim) throw new Error('no Binance · SIM account')
    const existing = ((await s.call('GET', '/v1/agents')).body.agents ?? []) as Array<{ id: string; name: string; status: string }>
    for (const a of existing.filter(a => a.name.startsWith('SIM ') && a.status !== 'ARCHIVED')) { await s.call('POST', `/v1/agents/${a.id}/pause`, {}); await s.call('POST', `/v1/agents/${a.id}/archive`, {}) }
    const mk = async (name: string, policy: Record<string, unknown>) => {
      const c = await s.call('POST', '/v1/agents', { name, policy }); if (c.status !== 201) throw new Error(`${name}: ${JSON.stringify(c.body)}`)
      const a = await s.call('POST', `/v1/agents/${c.body.agent.id}/activate`, { approve: true, version: 1 }); console.log('agent', name, a.status)
    }
    const tpl = await s.call('POST', '/v1/agents/strategy-from-template', { templateId: 'price_threshold', params: { level: 50000, direction: 1, timeframe: '5m' } })
    await mk('SIM BTC above 50k', { category: 'sentinel', objective: 'market_monitoring', accountId: sim.id, instrument: { asset: 'BTC', product: 'spot' }, strategy: tpl.body.strategy, mode: 'monitor', monitoring: { intervalSec: 30, triggerOn: 'edge' } })
    await mk('SIM BTC dip buyer', { category: 'strategy', objective: 'trading_strategy', accountId: sim.id, instrument: { asset: 'BTC', product: 'spot' },
      strategy: { version: 1, timeframe: '1m', root: { type: 'rule', left: { kind: 'price', field: 'close' }, op: 'gt', right: { kind: 'const', value: 1 } } },
      mode: 'approval', action: { kind: 'entry', side: 'BUY', sizing: { type: 'notional', value: '25' }, leverage: 1 }, monitoring: { intervalSec: 15, triggerOn: 'level', maxTriggers: 1 } })
  }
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
