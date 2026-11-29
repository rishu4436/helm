// Video prep (local helm_dev, demo user): soft-disconnect Binance Demo · Spot + Bybit Demo · Unified so they can be
// reconnected on camera, and revoke the simulator device so pairing can be shown. Prints no secrets.
import { demoSession } from './demo-session'
const s = await demoSession()
for (const c of (await s.call('GET', '/v1/connections')).body.connections)
  if (['Binance Demo · Spot', 'Bybit Demo · Unified'].includes(c.alias)) { const r = await s.app.inject({ method: 'DELETE', url: `/v1/connections/${c.id}`, headers: { authorization: `Bearer ${s.token}` } }); console.log('disconnect', c.alias, r.statusCode) }
for (const d of (await s.call('GET', '/v1/devices')).body.devices)
  if (!d.revokedAt) { const r = await s.app.inject({ method: 'DELETE', url: `/v1/devices/${d.id}`, headers: { authorization: `Bearer ${s.token}` } }); console.log('revoke', d.label, r.statusCode) }
await s.close()
