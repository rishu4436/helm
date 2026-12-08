import type { Prisma, PrismaClient } from '@prisma/client'
import { CoinGecko, ResearchError } from './coingecko'

async function increment(tx: Prisma.TransactionClient, key: string, expiresAt: Date, limit: number) {
  const changed = await tx.$executeRaw`
    INSERT INTO "MarketUsageCounter" ("key", "count", "expiresAt") VALUES (${key}, 1, ${expiresAt})
    ON CONFLICT ("key") DO UPDATE SET "count" = "MarketUsageCounter"."count" + 1
    WHERE "MarketUsageCounter"."count" < ${limit}
  `
  return changed === 1
}

function positive(raw: string | undefined, fallback: number) {
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 && n <= 2_000_000_000 ? n : fallback
}

export function createResearch(prisma: PrismaClient, env: NodeJS.ProcessEnv = process.env, fetch?: typeof globalThis.fetch) {
  const monthly = positive(env.COINGECKO_MONTHLY_CREDIT_BUDGET, 10_000)
  const minute = positive(env.COINGECKO_RATE_LIMIT, 60)
  const userMinute = positive(env.COINGECKO_USER_RATE_LIMIT, 12)
  return new CoinGecko({
    key: env.COINGECKO_API_KEY?.trim(), disabled: env.COINGECKO_DISABLED === 'true', monthly, minute, fetch,
    quota: {
      async reserve(userId, feature, at, limits) {
        const month = at.toISOString().slice(0, 7)
        const endMonth = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
        const endMinute = new Date((Math.floor(at.getTime() / 60_000) + 1) * 60_000)
        try {
          await prisma.$transaction(async tx => {
            if (!await increment(tx, `month:${month}`, endMonth, limits.monthly)) {
              throw new ResearchError('BUDGET', 'HELM has reached its CoinGecko request budget.')
            }
            if (!await increment(tx, `minute:${endMinute.toISOString()}`, endMinute, limits.minute)
              || !await increment(tx, `user-minute:${userId}:${endMinute.toISOString()}`, endMinute, userMinute)) {
              throw new ResearchError('RATE_LIMIT', 'The market request limit was reached. Try again in a minute.')
            }
            await increment(tx, `feature:${month}:${feature}`, endMonth, limits.monthly)
            await increment(tx, `user-month:${month}:${userId}`, endMonth, limits.monthly)
          })
        } catch (error) {
          if (error instanceof ResearchError) throw error
          throw new ResearchError('UNAVAILABLE', 'HELM could not check market data availability. Try again shortly.')
        }
        // Retain only the current throttling window and the prior two calendar months of aggregate data.
        if (Math.random() < .01) {
          const cutoff = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 2, 1))
          void prisma.marketUsageCounter.deleteMany({ where: { OR: [
            { expiresAt: { lt: at }, key: { startsWith: 'minute:' } },
            { expiresAt: { lt: at }, key: { startsWith: 'user-minute:' } },
            { expiresAt: { lt: cutoff } },
          ] } }).catch(() => undefined)
        }
      },
    },
  })
}
