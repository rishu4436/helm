import { demoSession } from '/workspace/helm/scripts/demo-session'
const s = await demoSession()
for (const c of (await s.call('GET', '/v1/connections')).body.connections) console.log('conn', c.id, c.alias, c.environment, c.state)
for (const d of (await s.call('GET', '/v1/devices')).body.devices) console.log('dev', d.id, d.label, d.revokedAt, d.lastSeenAt)
await s.close()
