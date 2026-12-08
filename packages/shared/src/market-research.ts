import { z } from 'zod'

export const marketDays = [1, 7, 30, 90, 365] as const
const daysSchema = z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90), z.literal(365)])
const levelKind = z.enum(['support', 'resistance'])
const levelSelection = z.enum(['support', 'resistance', 'both'])
export const marketLevelLabels = { support: 'Support', resistance: 'Resistance' } as const
export const assetIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/)
export const marketQuerySchema = z.object({
  view: z.enum(['overview', 'chart', 'candles', 'compare', 'analysis']),
  assets: z.array(z.string().trim().min(1).max(120)).min(1).max(2),
  days: daysSchema.default(7),
  mark: levelSelection.optional(),
}).strict().refine(q => q.assets.length === (q.view === 'compare' ? 2 : 1), { path: ['assets'], message: 'Select one asset, or two for a comparison.' })
  .refine(q => !q.mark || q.view === 'chart', { path: ['mark'], message: 'Support and resistance markers require a price chart.' })
export type MarketQuery = z.output<typeof marketQuerySchema>

const value = z.number().finite()
const point = z.tuple([z.number().int().positive(), value.positive()])
const candle = z.tuple([z.number().int().positive(), value.positive(), value.positive(), value.positive(), value.positive()])
const metric = z.object({ label: z.string().max(40), value: value.nullable(), unit: z.enum(['USD', '%', 'index']) })
const level = z.object({ kind: levelKind, price: value.positive().nullable() })
export type MarketLevel = z.infer<typeof level>
export const marketCardSchema = z.object({
  view: z.enum(['overview', 'chart', 'candles', 'compare', 'analysis']),
  title: z.string().max(200),
  days: daysSchema,
  source: z.literal('CoinGecko'),
  updatedAt: z.string().datetime().nullable(),
  stale: z.boolean(),
  mark: levelSelection.optional(),
  levels: z.array(level).max(2).optional(),
  series: z.array(z.object({
    id: assetIdSchema,
    name: z.string().max(120),
    symbol: z.string().max(32),
    price: value.nullable(),
    change24h: value.nullable(),
    returnPct: value.nullable(),
    intervalMinutes: z.number().int().positive().nullable(),
    observations: z.number().int().nonnegative(),
    points: z.array(point).max(96),
    candles: z.array(candle).max(96).optional(),
    metrics: z.array(metric).max(20),
  })).min(1).max(2),
  limitations: z.array(z.string().max(200)).max(5),
})
export type MarketCard = z.infer<typeof marketCardSchema>

export const marketBriefQuery = z.discriminatedUnion('scope', [
  z.object({ scope: z.enum(['global', 'trending', 'categories', 'movers', 'derivatives']) }).strict(),
  z.object({ scope: z.literal('liquidity'), network: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
    address: z.string().regex(/^[a-zA-Z0-9]{20,90}$/) }).strict(),
])
export type MarketBriefQuery = z.infer<typeof marketBriefQuery>
export const marketBriefSchema = z.object({
  title: z.string().max(80),
  source: z.enum(['CoinGecko', 'GeckoTerminal']),
  updatedAt: z.string().datetime().nullable(),
  stale: z.boolean(),
  rows: z.array(z.object({ label: z.string().max(120), metrics: z.array(metric).max(5) })).min(1).max(10),
})
export type MarketBrief = z.infer<typeof marketBriefSchema>
