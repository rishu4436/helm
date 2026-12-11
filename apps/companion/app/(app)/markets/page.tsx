'use client'
import { useSearchParams } from 'next/navigation'
import { Suspense, useState } from 'react'
import { useApi } from '@/lib/hooks'
import { ago, usd } from '@/lib/format'
import { api, ApiError } from '@/lib/api'
import { marketDays, type MarketBriefQuery, type MarketQuery } from '@helm/shared'
import { Btn, Card, ErrorNote, PageHeader, Segmented, Skeleton } from '../../ui'
import { MarketBriefCard, MarketResearchCard } from '../ask/market-card'

type Venue = { venue: string; source?: string; instrumentId?: string; bid: string | null; ask: string | null; spreadBps: string | null; depthUsd10bps?: string | null; ageMs?: number; error?: string }
const ASSETS = ['BTC', 'ETH', 'SOL', 'BNB']

function Markets() {
  const q = useSearchParams()
  const initialAsset = q.get('asset')
  const [booksOpen, setBooksOpen] = useState(Boolean(initialAsset))
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Markets" subtitle="Find a token chart or manage your price alerts." />
      <IndependentResearch />
      <PriceAlerts />
      <details className="card mt-5 px-4 py-3" open={booksOpen} onToggle={e => setBooksOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer text-sm font-medium">Compare exchange order books</summary>
        {booksOpen && <ExchangeBooks initialAsset={initialAsset ?? 'BTC'} />}
      </details>
    </div>
  )
}

function ExchangeBooks({ initialAsset }: { initialAsset: string }) {
  const [asset, setAsset] = useState(initialAsset.toUpperCase())
  const [product, setProduct] = useState<'spot' | 'perp'>('spot')
  const wl = useApi<{ source: string; items: Array<{ asset: string; price: string | null; at: string | null }> }>('/v1/markets/watchlist', { poll: 10000 })
  const mk = useApi<{ venues: Venue[] }>(`/v1/markets/${asset}?product=${product}`, { poll: 8000 })
  const ok = (mk.data?.venues ?? []).filter(v => v.bid && v.ask)
  const bestBid = [...ok].sort((a, b) => Number(b.bid) - Number(a.bid))[0], bestAsk = [...ok].sort((a, b) => Number(a.ask) - Number(b.ask))[0]
  const mids = ok.map(v => (Number(v.bid) + Number(v.ask)) / 2)
  const disp = mids.length > 1 ? ((Math.max(...mids) - Math.min(...mids)) / Math.min(...mids)) * 10000 : null
  const deepest = [...ok].sort((a, b) => Number(b.depthUsd10bps ?? 0) - Number(a.depthUsd10bps ?? 0))[0]
  return (
    <div>
      <section className="mt-4 flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-graphite-300">Bid, ask and depth from public venue data.</p>
        <div className="flex gap-2"><Segmented value={product} onChange={setProduct} options={[['spot', 'Spot'], ['perp', 'Perpetual']]} testId="mk-product" /><Btn onClick={() => { mk.reload(); wl.reload() }}>Refresh</Btn></div>
      </section>
      <div className="mb-6 mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
        {(wl.data?.items ?? ASSETS.map(a => ({ asset: a, price: null, at: null }))).map(i => (
          <button key={i.asset} onClick={() => setAsset(i.asset)} aria-pressed={asset === i.asset} className={`card p-4 text-left ${asset === i.asset ? 'border-amber-helm' : 'hover:border-graphite-700'}`} data-testid={`asset-${i.asset}`}>
            <div className="text-xs font-semibold tracking-[0.14em] text-graphite-500">{i.asset}</div><div className="num mt-1 text-xl">{usd(i.price, Number(i.price) < 10 ? 4 : 2)}</div><div className="text-[11px] text-graphite-500">{ago(i.at)}</div>
          </button>
        ))}
      </div>
      <ErrorNote error={mk.error} onRetry={mk.reload} />
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="card p-4"><div className="text-xs text-graphite-500">Best bid (sell here)</div><div className="num text-lg text-up">{bestBid ? `${usd(bestBid.bid)} · ${bestBid.venue}` : '—'}</div></div>
        <div className="card p-4"><div className="text-xs text-graphite-500">Best ask (buy here)</div><div className="num text-lg text-up">{bestAsk ? `${usd(bestAsk.ask)} · ${bestAsk.venue}` : '—'}</div></div>
        <div className="card p-4"><div className="text-xs text-graphite-500">Cross-venue dispersion · deepest book</div><div className="num text-lg">{disp !== null ? `${disp.toFixed(1)} bps` : '—'} · {deepest?.venue ?? '—'}</div></div>
      </div>
      <Card title={`${asset} ${product === 'perp' ? 'perpetual' : 'spot'} books`} className="mt-6" pad={false}>
        {!mk.data ? <div className="p-5"><Skeleton /></div> : (
          <table className="tbl"><thead><tr><th>Venue</th><th className="r">Bid</th><th className="r">Ask</th><th className="r">Spread</th><th className="r">Depth ±10 bps</th><th className="r">Age</th><th>Source</th><th></th></tr></thead>
            <tbody>{mk.data.venues.map(v => (
              <tr key={v.venue}><td className="font-medium capitalize">{v.venue}</td>
                {v.error ? <td colSpan={6} className="text-xs text-down">{v.error}</td> : <>
                  <td className={`r num ${bestBid?.venue === v.venue ? 'text-up' : ''}`}>{usd(v.bid)}</td><td className={`r num ${bestAsk?.venue === v.venue ? 'text-up' : ''}`}>{usd(v.ask)}</td><td className="r num whitespace-nowrap">{v.spreadBps ?? '—'} bps</td><td className="r num">{usd(v.depthUsd10bps, 0)}</td><td className="r num text-xs text-graphite-500">{v.ageMs !== undefined ? `${v.ageMs} ms` : '—'}</td><td className="text-xs text-graphite-500">{v.source}</td></>}
                <td className="text-right">{v.venue !== 'okx' && !v.error ? <Btn variant="quiet" href={`/terminal?asset=${asset}&product=${product}`}>Trade</Btn> : <span className="text-[11px] text-graphite-500">{v.venue === 'okx' ? 'data only' : ''}</span>}</td></tr>
            ))}</tbody></table>
        )}
        <div className="border-t border-graphite-800 px-5 py-2 text-[11px] text-graphite-500">Public order books from each venue (OKX public data comes from its production host, read-only). Prices are not advice.</div>
      </Card>
    </div>
  )
}

interface PriceAlert {
  id: string
  assetName: string
  direction: 'above' | 'below'
  thresholdUsd: string
  status: 'ACTIVE' | 'TRIGGERED' | 'CANCELLED'
}

function PriceAlerts() {
  const alerts = useApi<{ alerts: PriceAlert[] }>('/v1/market/price-alerts')
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (!alerts.data?.alerts.length) return null
  const cancel = async (id: string) => {
    setPending(id); setError(null)
    try { await api(`/v1/market/price-alerts/${encodeURIComponent(id)}`, { method: 'DELETE' }); alerts.reload() }
    catch (e) { setError(e instanceof ApiError ? e.message : 'Could not cancel the alert.') }
    finally { setPending(null) }
  }
  return <Card title="CoinGecko price alerts" className="mt-4">
    <ul className="divide-y divide-graphite-800">
      {alerts.data.alerts.map(a => <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
        <span>{a.assetName} at or {a.direction} {usd(a.thresholdUsd, Number(a.thresholdUsd) < .01 ? 10 : 2)} <span className="ml-2 text-xs text-graphite-400">{a.status.toLowerCase()}</span></span>
        {a.status === 'ACTIVE' && <Btn onClick={() => cancel(a.id)} busy={pending === a.id} disabled={pending !== null}>Cancel alert</Btn>}
      </li>)}
    </ul>
    {error && <p role="alert" className="text-sm text-down">{error}</p>}
  </Card>
}

type MarketOutcome = { card?: { data: unknown; kind: 'market' | 'market_brief' | 'clarify' | 'info' }; result?: { error?: string; question?: string; unresolved?: string; options?: Array<{ id: string; alias: string }> } }
const briefs: Array<[MarketBriefQuery['scope'], string]> = [['global', 'Global market'], ['trending', 'Trending'], ['categories', 'Categories'], ['movers', 'Top movers'], ['derivatives', 'Derivatives']]

function IndependentResearch() {
  const [view, setView] = useState<MarketQuery['view']>('chart')
  const [asset, setAsset] = useState('')
  const [comparison, setComparison] = useState('')
  const [days, setDays] = useState<MarketQuery['days']>(7)
  const [response, setResponse] = useState<MarketOutcome | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function load(path: string, body: unknown) {
    setBusy(true); setError(null); setResponse(null)
    try { setResponse(await api<MarketOutcome>(path, { method: 'POST', body })) }
    catch (e) { setError(e instanceof ApiError ? e.message : 'Market research is unavailable.') }
    finally { setBusy(false) }
  }

  function research() {
    return load('/v1/market/research', { view, assets: view === 'compare' ? [asset, comparison] : [asset], days })
  }

  function choose(id: string) {
    const target = response?.result?.unresolved
    const exact = `id:${id}`
    const first = target === asset.trim() ? exact : asset
    const second = target === comparison.trim() ? exact : comparison
    setAsset(first); setComparison(second)
    return load('/v1/market/research', { view, assets: view === 'compare' ? [first, second] : [first], days })
  }

  return <Card title="Find a token">
    <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" onSubmit={e => { e.preventDefault(); void research() }}>
      <label className="text-sm lg:col-span-2">Token<input className="input mt-1" value={asset} onChange={e => setAsset(e.target.value)} placeholder="e.g. Bitcoin or BTC" required maxLength={120} /></label>
      <label className="text-sm">View<select className="input mt-1" value={view} onChange={e => setView(e.target.value as MarketQuery['view'])}>
        <option value="overview">Overview</option><option value="chart">Price chart</option><option value="candles">Candlesticks</option><option value="analysis">Indicators</option><option value="compare">Comparison</option>
      </select></label>
      <label className="text-sm">Period<select className="input mt-1" value={days} disabled={view === 'overview'} onChange={e => setDays(Number(e.target.value) as MarketQuery['days'])}>
        {marketDays.map(d => <option key={d} value={d}>{d === 1 ? '24 hours' : `${d} days`}</option>)}
      </select></label>
      {view === 'compare' && <label className="text-sm lg:col-span-2">Compare with<input className="input mt-1" required maxLength={120} placeholder="Second asset" value={comparison} onChange={e => setComparison(e.target.value)} /></label>}
      <Btn className="self-end justify-center" type="submit" variant="amber" busy={busy}>{view === 'chart' ? 'Show chart' : 'Show results'}</Btn>
    </form>
    <div className="mt-4 flex flex-wrap gap-2">
      {briefs.map(([scope, title]) => <Btn key={scope} disabled={busy} onClick={() => load('/v1/market/brief', { scope })}>{title}</Btn>)}
    </div>
    {response?.card?.kind === 'market' && <div className="mt-4"><MarketResearchCard data={response.card.data} /></div>}
    {response?.card?.kind === 'market_brief' && <div className="mt-4"><MarketBriefCard data={response.card.data} /></div>}
    {(error || response?.result?.error || response?.result?.question) && <div role="status" className="mt-4 text-sm text-graphite-300">
      <p>{error || response?.result?.error || response?.result?.question}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {response?.result?.options?.map(o => <Btn key={o.id} onClick={() => choose(o.id)} disabled={busy}>{o.alias}</Btn>)}
      </div>
    </div>}
  </Card>
}

export default function Page() { return <Suspense><Markets /></Suspense> }
