import type { PrismaClient } from '@prisma/client'
import { assetIdSchema } from '@helm/shared'
import { z } from 'zod'
import type { CoinGecko } from './coingecko'
import { httpErr } from '../agents/service'

export const alertDraft = z.object({ assetId: assetIdSchema, direction: z.enum(['above', 'below']), thresholdUsd: z.number().min(1e-12).max(1e9) }).strict()
type AlertDraft = z.infer<typeof alertDraft>
const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 10 })

export function priceAlertPhrase(text: string) {
  const match = text.trim().match(/^(?:alert|notify|tell|ping|warn) me (once )?(?:if|when) (.{1,120}?)\s+(?:(?:falls?|drops?|goes?|rises?|crosses?|is)\s+)?(above|over|below|under)\s+\$?([\d,]+(?:\.\d+)?)(?:\s*(k|m|b))?(?:\s+(?:usd|dollars?))?[?.!]?$/i)
  if (!match) return
  const [, once, asset, side, amount, unit] = match
  const thresholdUsd = Number(amount!.replace(/,/g, '')) * ({ k: 1e3, m: 1e6, b: 1e9 }[unit?.toLowerCase() ?? ''] ?? 1)
  const direction = /above|over/i.test(side!) ? 'above' as const : 'below' as const
  if (thresholdUsd >= 1e-12 && thresholdUsd <= 1e9) return { asset: asset!, direction, thresholdUsd, once: Boolean(once) }
}

export async function createPriceAlert(prisma: PrismaClient, service: CoinGecko, userId: string, draft: AlertDraft) {
  if (!service.enabled) throw httpErr(503, 'MARKET_UNAVAILABLE', 'CoinGecko price alerts are currently unavailable.')
  const lookup = await service.research({ view: 'overview', assets: [`id:${draft.assetId}`], days: 7 }, userId)
  if (!('card' in lookup) || !lookup.card.series[0]) throw httpErr(422, 'MARKET_ASSET_NOT_FOUND', 'Choose a supported CoinGecko asset.')
  const coin = lookup.card.series[0]
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT true AS locked FROM pg_advisory_xact_lock(hashtext(${`helm-market-alert:${userId}`})::bigint)`
    const matching = await tx.marketPriceAlert.findFirst({ where: { userId, status: 'ACTIVE', ...draft } })
    if (matching) return matching
    if (await tx.marketPriceAlert.count({ where: { userId, status: 'ACTIVE' } }) >= 10) {
      throw httpErr(422, 'ALERT_LIMIT', 'This account already has 10 active price alerts.')
    }
    return tx.marketPriceAlert.create({ data: { userId, ...draft, assetName: coin.name } })
  })
}

export async function evaluatePriceAlerts(prisma: PrismaClient, service: Pick<CoinGecko, 'enabled' | 'currentPrices'>, now = new Date()) {
  if (!service.enabled) return 0
  const due = await prisma.marketPriceAlert.findMany({ where: { status: 'ACTIVE', nextRunAt: { lte: now } }, orderBy: [{ nextRunAt: 'asc' }, { id: 'asc' }], take: 20 })
  const next = new Date(now.getTime() + 90_000)
  const claimed = []
  for (const alert of due) {
    const claim = await prisma.marketPriceAlert.updateMany({ where: { id: alert.id, status: 'ACTIVE', nextRunAt: alert.nextRunAt }, data: { nextRunAt: next } })
    if (claim.count) claimed.push(alert)
  }
  if (!claimed.length) return 0
  // The operator-paid worker uses a separate budget identity. Requests are still covered by the global cap.
  const prices = new Map((await service.currentPrices(claimed.map(a => a.assetId), 'helm-price-worker')).map(coin => [coin.id, coin]))
  let triggered = 0
  for (const alert of claimed) {
    const coin = prices.get(alert.assetId)
    const price = coin?.current_price
    const age = coin?.last_updated ? now.getTime() - Date.parse(coin.last_updated) : Infinity
    if (price == null || age > 180_000 || age < -30_000) continue
    const met = alert.direction === 'above' ? price >= Number(alert.thresholdUsd) : price <= Number(alert.thresholdUsd)
    const fired = await prisma.$transaction(async tx => {
      const state = await tx.marketPriceAlert.updateMany({
        where: { id: alert.id, status: 'ACTIVE', nextRunAt: next },
        data: met ? { lastRunAt: now, status: 'TRIGGERED', triggeredAt: now } : { lastRunAt: now },
      })
      if (state.count && met) {
        await tx.notificationDelivery.create({ data: { userId: alert.userId, channel: 'in_app', dedupeKey: `market-price-alert:${alert.id}`,
          severity: 'notice', title: `${alert.assetName} price alert`, body: `CoinGecko reported ${fmt.format(price)}, ${alert.direction === 'above' ? 'at or above' : 'at or below'} ${fmt.format(Number(alert.thresholdUsd))}.`,
          status: 'DELIVERED', deliveredAt: now } })
      }
      return state.count > 0 && met
    })
    if (fired) triggered++
  }
  return triggered
}
