/**
 * Standalone HELM Agent worker (Deployment modes A/B/C). Needs DATABASE_URL and HELM_CREDENTIAL_KEY (same values as the API,
 * so it can read the owner's encrypted Demo credentials server-side for account conditions and proposal previews).
 * Exposes GET /health on WORKER_HEALTH_PORT (default 4100) for Docker/systemd/Render health checks.
 */
import { createServer } from 'node:http'
import { PrismaClient } from '@prisma/client'
import { loadKey } from '@helm/security'
import { assertLiveTradingDisabled } from '@helm/shared'
import { makeAdapterFactory } from './registry'
import { AgentWorker, workerHealth } from './agents/worker'
import { MarketDataService } from './agents/market-data'

assertLiveTradingDisabled()
const prisma = new PrismaClient()
const worker = new AgentWorker({ prisma, key: loadKey(process.env.HELM_CREDENTIAL_KEY), adapters: makeAdapterFactory() }, {
  mode: 'standalone', md: new MarketDataService(undefined, prisma),
  tickMs: Number(process.env.HELM_AGENT_TICK_MS ?? 5000), concurrency: Number(process.env.HELM_AGENT_CONCURRENCY ?? 4), perUser: Number(process.env.HELM_AGENT_PER_USER ?? 3),
})
await worker.start()
const port = Number(process.env.PORT ?? process.env.WORKER_HEALTH_PORT ?? 4100)
const srv = createServer(async (req, res) => {
  if (req.url === '/health' || req.url === '/') {
    const h = await workerHealth(prisma).catch(() => null)
    const mine = h?.workers.find(w => worker.id.startsWith(w.id))
    res.writeHead(mine && h?.status !== 'KILL_SWITCH' ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: h?.status ?? 'DB_UNREACHABLE', worker: worker.id.replace(/-[0-9]+-[a-f0-9]+$/, ''), stats: worker.stats, md: worker.md.stats }))
  } else { res.writeHead(404); res.end() }
}).listen(port, process.env.HOST ?? '0.0.0.0')
const stop = async () => { srv.close(); await worker.stop(); await prisma.$disconnect(); process.exit(0) }
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
