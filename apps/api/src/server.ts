import { PrismaClient } from '@prisma/client'
import { loadKey } from '@helm/security'
import { buildApp, defaultCorsOrigins } from './app'
import { AgentWorker } from './agents/worker'

if (process.env.NODE_ENV === 'production') {
  const session = process.env.HELM_SESSION_SECRET
  if (!session || session.length < 32) throw new Error('HELM_SESSION_SECRET must be set to at least 32 characters in production')
}

const prisma = new PrismaClient()
const app = await buildApp({
  prisma,
  credentialKey: loadKey(process.env.HELM_CREDENTIAL_KEY),
  logger: true,
  rateLimitMax: process.env.HELM_RATE_LIMIT_MAX ? Number(process.env.HELM_RATE_LIMIT_MAX) : undefined,
  // Local load tests only (many guests from one IP); ignored in production.
  rateLimitScale: process.env.NODE_ENV !== 'production' && process.env.HELM_RATE_LIMIT_SCALE ? Number(process.env.HELM_RATE_LIMIT_SCALE) : undefined,
  corsOrigins: defaultCorsOrigins(),
})
const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000)
const host = process.env.HOST ?? (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1')
await app.listen({ port, host })

// Optional in-process agent worker (zero extra cost). On a free Render web service the whole process sleeps when idle,
// so monitoring stops too; the heartbeat makes that visible. Prefer the standalone worker (src/worker-main.ts) for 24/7.
let worker: AgentWorker | null = null
if (process.env.HELM_AGENT_WORKER === 'inline') {
  worker = new AgentWorker(app.helmCtx, { mode: 'inline', research: app.helmCtx.research, tickMs: Number(process.env.HELM_AGENT_TICK_MS ?? 5000) })
  await worker.start()
}
// Optional free keep-alive (preview only): ping our own PUBLIC URL so the platform proxy sees traffic and a free
// instance does not idle out while agents should be monitoring. Uses free-tier hours (~720 h/month for one service).
let keepAlive: NodeJS.Timeout | null = null
const kaUrl = process.env.HELM_KEEPALIVE_URL
if (kaUrl && /^https:\/\//.test(kaUrl)) {
  const everyMs = Math.max(60_000, Number(process.env.HELM_KEEPALIVE_MS ?? 600_000))
  keepAlive = setInterval(() => { fetch(`${kaUrl.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(15_000) }).catch(() => null) }, everyMs)
  keepAlive.unref()
  app.log.info({ everyMs }, 'keep-alive enabled')
}
const shutdown = async (sig: string) => {
  app.log.info({ sig }, 'shutting down')
  if (keepAlive) clearInterval(keepAlive)
  await worker?.stop().catch(() => null)
  await app.close().catch(() => null)
  await prisma.$disconnect().catch(() => null)
  process.exit(0)
}
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGINT', () => void shutdown('SIGINT'))
