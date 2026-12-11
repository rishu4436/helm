import { describe, expect, it, vi } from 'vitest'
import { CoinGecko, ResearchError } from './coingecko'
import { deterministicResearch, interpretMarketJson, marketLevelRequest, priorResearch, researchSummary, resolveMarketTimeframe, runResearch } from '../ai/research'

const bitcoin = { id: 'bitcoin', name: 'Bitcoin', symbol: 'btc' }
const bitcoinLookalike = { id: 'bitcoin-reference-fixture', name: 'Bitcoin', symbol: 'btc2' }
const ether = { id: 'ethereum', name: 'Ethereum', symbol: 'eth' }
const aster = { id: 'aster-coin', name: 'Aster', symbol: 'aster' }
const otherAster = { id: 'aster-second', name: 'Other Aster', symbol: 'aster' }
const time = Date.parse('2026-10-01T00:00:00Z')
const response = (coins: typeof bitcoin[]) => coins.map(c => ({
  ...c, current_price: 100, market_cap: 120, total_volume: 30, price_change_percentage_24h: 1, last_updated: new Date(time).toISOString(),
}))
const history = (base = 100) => Array.from({ length: 51 }, (_, i) => [time + i * 3600_000, base + i])

function fixture() {
  const calls: URL[] = []
  const reserve = vi.fn(async () => undefined)
  let now = time
  let status = 200
  const service = new CoinGecko({ key: 'operator-secret-fixture', monthly: 99, minute: 7, quota: { reserve }, now: () => now,
    fetch: async (url, options) => {
      const target = new URL(url.toString())
      calls.push(target)
      expect(target.hostname).toBe('pro-api.coingecko.com')
      expect(target.toString()).not.toContain('operator-secret-fixture')
      expect(new Headers(options?.headers).get('x-cg-pro-api-key')).toBe('operator-secret-fixture')
      expect(options?.redirect).toBe('error')
      if (status !== 200) return new Response(null, { status, headers: { 'retry-after': '5' } })
      if (target.pathname.endsWith('/search')) {
        const query = target.searchParams.get('query')
        return Response.json({ coins: query === 'bitcoin' ? [bitcoin, bitcoinLookalike] : query === 'ethereum' ? [ether] : query === 'aster' ? [aster, otherAster] : [] })
      }
      if (target.pathname.endsWith('/market_chart')) return Response.json({ prices: history(target.pathname.includes('ethereum') ? 200 : 100), total_volumes: history() })
      if (target.pathname.endsWith('/markets')) return Response.json(response([bitcoin, ether, aster].filter(c => target.searchParams.get('ids')?.split(',').includes(c.id))))
      throw new Error('Unexpected test URL')
    },
  })
  return { service, calls, reserve, status(v: number) { status = v }, step(ms: number) { now += ms } }
}

describe('CoinGecko market research', () => {
  it('marks requested levels using observed prices and retains them on timeframe follow-ups', async () => {
    const f = fixture()
    const spoken = marketLevelRequest('Mark resistence for token Bitcoin over the past 30 days.')
    expect(spoken?.query).toEqual({ view: 'chart', mark: 'resistance', assets: ['Bitcoin'], days: 30 })
    const result = await runResearch(f.service, 'a', spoken?.query)
    expect(result.card).toMatchObject({ kind: 'market', data: { mark: 'resistance', levels: [{ kind: 'resistance', price: 148 }] } })
    expect(researchSummary(result)).toContain('Resistance estimate $148')
    expect(f.calls.every(call => !call.pathname.endsWith('/ohlc'))).toBe(true)
    const prior = priorResearch([{ role: 'assistant', cards: [result.card] }])
    expect(marketLevelRequest('Mark support and resistance on this chart', prior)?.query).toEqual({ view: 'chart', mark: 'both', assets: ['bitcoin'], days: 30 })
    expect(deterministicResearch('What about the last week?', prior)).toEqual({ view: 'chart', mark: 'resistance', assets: ['bitcoin'], days: 7 })
    expect(deterministicResearch('Same for Ethereum', prior)).toEqual({ view: 'chart', mark: 'resistance', assets: ['Ethereum'], days: 30 })
    expect(deterministicResearch('Could you make it ninety days?', prior)).toEqual({ view: 'chart', mark: 'resistance', assets: ['bitcoin'], days: 90 })
    expect(marketLevelRequest("Mark Bitcoin’s resistance", prior)?.query?.days).toBe(30)
    expect(marketLevelRequest('Mark resistance for token')?.query).toBeUndefined()
    expect(marketLevelRequest('Alert me when Bitcoin breaks resistance')).toBeUndefined()
  })

  it.each(['Show me Bitcoin’s chart for seven days', 'Bitcoin chart over the past week', 'Could you show me how Bitcoin moved last week?', "Plot Bitcoin's price for 7 days"] as const)('recognizes the chart request %s', phrase => {
    expect(deterministicResearch(phrase)).toEqual({ view: 'chart', days: 7, assets: ['Bitcoin'] })
  })
  it('accepts only bounded public-market intents from a JSON-only model', () => {
    expect(interpretMarketJson('{"kind":"research","query":{"view":"chart","assets":["Bitcoin"],"days":7}}')).toMatchObject({ kind: 'research', query: { days: 7 } })
    expect(interpretMarketJson('{"kind":"prepare_trade","query":{"asset":"BTC"}}')).toBeNull()
    expect(interpretMarketJson('{"kind":"research","query":{"view":"compare","assets":["Bitcoin"],"days":7}}')).toBeNull()
    expect(interpretMarketJson('{"kind":"brief","query":{"scope":"liquidity","network":"../key","address":"40123456789012345678"}}')).toBeNull()
  })
  it('coalesces lookups and calculates a chart from observed values only', async () => {
    const f = fixture()
    const query = { view: 'chart', days: 7, assets: ['Bitcoin'] } as const
    const turns = await Promise.all(['a', 'b', 'c'].map(user => runResearch(f.service, user, query)))
    expect(f.calls).toHaveLength(3)
    expect(f.reserve).toHaveBeenCalledTimes(3)
    expect(turns[0]?.card).toMatchObject({ kind: 'market', data: { updatedAt: new Date(time + 50 * 3600_000).toISOString(), source: 'CoinGecko', series: [{ id: 'bitcoin', returnPct: 50, observations: 51, intervalMinutes: 60 }] } })
    expect(turns[0]?.card?.data.series).toEqual(turns[2]?.card?.data.series)
    expect(JSON.stringify(turns[0]?.result)).not.toContain('"points"')
    expect(JSON.stringify(turns)).not.toContain('operator-secret-fixture')
  })

  it('calculates indicators and resumes context through comparison and a timeframe change', async () => {
    const f = fixture()
    const first = deterministicResearch("Show me Bitcoin's seven-day chart")!
    expect(first).toEqual({ view: 'chart', days: 7, assets: ['Bitcoin'] })
    const turn = await runResearch(f.service, 'a', first)
    const prior = priorResearch([{ role: 'assistant', cards: [turn.card] }])
    const query = deterministicResearch('Compare it with Ethereum', prior)!
    expect(query).toEqual({ view: 'compare', days: 7, assets: ['bitcoin', 'Ethereum'] })
    const compare = await runResearch(f.service, 'a', query, prior)
    expect(compare.card).toMatchObject({ kind: 'market', data: { series: [{ returnPct: 50 }, { returnPct: 25 }] } })
    const compared = priorResearch([{ role: 'assistant', cards: [compare.card] }])
    expect(deterministicResearch('What about the last month?', compared)).toEqual({ view: 'compare', days: 30, assets: ['bitcoin', 'ethereum'] })
    expect(deterministicResearch('Could you zoom out to cover thirty days?', prior)).toEqual({ view: 'chart', days: 30, assets: ['bitcoin'] })
    expect(resolveMarketTimeframe('Could you zoom out to cover thirty days?', { view: 'chart', days: 90, assets: ['ethereum'] }, prior)).toEqual({ view: 'chart', days: 30, assets: ['bitcoin'] })
    expect(resolveMarketTimeframe('Could you plot Bitcoin?', { view: 'chart', days: 30, assets: ['bitcoin'] })).toMatchObject({ days: 7 })
    expect(resolveMarketTimeframe('I want to see Bitcoin over the past seven days.', { view: 'chart', days: 30, assets: ['bitcoin'] })).toMatchObject({ days: 7 })
    expect(deterministicResearch('Show me its seven-day chart', prior)).toEqual({ view: 'chart', days: 7, assets: ['bitcoin'] })
    expect(deterministicResearch('Show my Binance portfolio', prior)).toBeUndefined()
    const analysis = await runResearch(f.service, 'a', { view: 'analysis', days: 7, assets: ['bitcoin'] }, prior)
    expect(analysis.card?.data.series).toMatchObject([{ metrics: expect.arrayContaining([{ label: 'SMA 20', value: 139.5, unit: 'USD' }, { label: 'RSI 14', value: 100, unit: 'index' }]) }])
  })

  it('asks instead of guessing a duplicate name and accepts its exact candidate ID', async () => {
    const f = fixture()
    const first = await runResearch(f.service, 'a', { view: 'analysis', days: 7, assets: ['ASTER'] })
    expect(first.card).toMatchObject({ kind: 'clarify', data: { options: [{ id: 'aster-coin' }, { id: 'aster-second' }] } })
    expect(f.calls).toHaveLength(1)
    const prior = priorResearch([{ role: 'assistant', cards: [first.card] }])
    const selected = deterministicResearch('aster-coin', prior)
    const turn = await runResearch(f.service, 'a', selected, prior)
    expect(turn.card).toMatchObject({ kind: 'market', data: { series: [{ id: 'aster-coin' }] } })
  })

  it('marks stale cache and honours Retry-After without issuing further calls', async () => {
    const f = fixture()
    const query = { view: 'overview', days: 7, assets: ['Bitcoin'] } as const
    await runResearch(f.service, 'a', query)
    f.step(61_000)
    f.status(429)
    const stale = await runResearch(f.service, 'a', query)
    expect(stale.card?.data.stale).toBe(true)
    const limited = await runResearch(f.service, 'a', { ...query, assets: ['Ethereum'] })
    expect(limited.result).toMatchObject({ error: /temporarily unavailable/ })
    expect(f.calls).toHaveLength(3)
  })

  it('rejects malformed requests and stops at budget denial', async () => {
    const f = fixture()
    const query = { view: 'chart', days: 7, assets: ['bitcoin'] }
    await runResearch(f.service, 'a', { ...query, path: '/key' })
    expect(f.calls).toHaveLength(0)
    f.reserve.mockRejectedValueOnce(new ResearchError('BUDGET', 'Budget reached'))
    expect((await runResearch(f.service, 'a', query)).result).toEqual({ error: 'Budget reached' })
    expect(f.calls).toHaveLength(0)
  })
})
