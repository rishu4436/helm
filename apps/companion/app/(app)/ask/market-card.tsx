'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { marketBriefSchema, marketCardSchema, marketLevelLabels } from '@helm/shared'

const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 6 })
const count = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 })
const percent = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`
const palette = ['#e6b55a', '#7edaad']
const levelColors = { resistance: '#f38d88', support: '#7edaad' }

export function MarketResearchCard({ data }: { data: unknown }) {
  const research = useMemo(() => {
    const card = marketCardSchema.safeParse(data)
    return card.success ? card.data : null
  }, [data])
  const canvas = useRef<HTMLCanvasElement>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const comparison = research?.view === 'compare'
  const plot = useMemo(() => research?.series.map(s => ({
    ...s,
    values: s.points.map(([t, p]) => ({ t, value: comparison ? (p / s.points[0]![1] - 1) * 100 : p })),
  })) ?? [], [research, comparison])
  const series = useMemo(() => plot.filter(s => s.values.length >= 2), [plot])
  const levels = comparison ? undefined : research?.levels
  const times = series.flatMap(s => s.values.map(p => p.t))
  const start = Math.min(...times), end = Math.max(...times)
  const drawing = series.length > 0

  useEffect(() => {
    const el = canvas.current
    if (!el || !drawing) return
    const draw = () => {
      const bounds = el.getBoundingClientRect()
      const w = bounds.width, h = bounds.height
      const dpr = window.devicePixelRatio || 1
      el.width = Math.round(w * dpr); el.height = Math.round(h * dpr)
      const ctx = el.getContext('2d')
      if (!ctx || w < 10) return
      ctx.scale(dpr, dpr)
      const values = series.flatMap(s => [...s.values.map(p => p.value), ...(s.candles ?? []).flatMap(c => [c[2], c[3]])])
      for (const { price } of levels ?? []) if (price !== null) values.push(price)
      const bottom = Math.min(...values), top = Math.max(...values)
      const x = (t: number) => 8 + (t - start) / Math.max(1, end - start) * (w - 16)
      const y = (v: number) => top === bottom ? h / 2 : h - 8 - (v - bottom) / (top - bottom) * (h - 16)
      ctx.strokeStyle = 'rgba(160, 160, 160, .22)'
      for (const gy of [8, h / 2, h - 8]) {
        ctx.beginPath(); ctx.moveTo(8, gy); ctx.lineTo(w - 8, gy); ctx.stroke()
      }
      for (const { kind, price } of levels ?? []) {
        if (price === null) continue
        ctx.strokeStyle = levelColors[kind]
        ctx.lineWidth = 1.5
        ctx.setLineDash(kind === 'resistance' ? [7, 4] : [2, 3])
        ctx.beginPath(); ctx.moveTo(8, y(price)); ctx.lineTo(w - 8, y(price)); ctx.stroke()
      }
      series.forEach((s, i) => {
        if (s.candles?.length) {
          const bodyWidth = Math.max(2, Math.min(12, (w - 16) / s.candles.length * .55))
          ctx.setLineDash([])
          for (const [timestamp, open, high, low, close] of s.candles) {
            const cx = x(timestamp)
            ctx.strokeStyle = close >= open ? '#7edaad' : '#f38d88'
            ctx.fillStyle = ctx.strokeStyle
            ctx.lineWidth = 1
            ctx.beginPath(); ctx.moveTo(cx, y(high)); ctx.lineTo(cx, y(low)); ctx.stroke()
            ctx.fillRect(cx - bodyWidth / 2, Math.min(y(open), y(close)), bodyWidth, Math.max(1, Math.abs(y(open) - y(close))))
          }
          return
        }
        ctx.strokeStyle = palette[i]!
        ctx.lineWidth = 2
        ctx.setLineDash(i ? [4, 3] : [])
        ctx.beginPath()
        s.values.forEach((p, j) => (j ? ctx.lineTo(x(p.t), y(p.value)) : ctx.moveTo(x(p.t), y(p.value))))
        ctx.stroke()
      })
    }
    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(el)
    return () => observer.disconnect()
  }, [drawing, start, end, levels, series])

  if (!research) return null
  return (
    <section data-testid="ask-market" className="w-full space-y-3 rounded-lg border border-graphite-700 p-3 sm:p-4" aria-label={research.title}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">{research.title}</h2>
        <p className="text-xs text-graphite-400">{research.view === 'overview' ? 'Market overview' : `${research.days}-day ${research.view}`}{research.stale ? ' · Cached' : ''}</p>
      </div>
      <div className="flex flex-wrap gap-4">
        {plot.map((s, i) => <div key={s.id}>
          <span className="text-xs uppercase" style={{ color: palette[i] }}>{s.symbol}</span>
          <div className="text-lg tabular-nums">{s.price === null ? 'Unavailable' : currency.format(s.price)}</div>
          <p className="text-xs text-graphite-400">{research.view === 'overview' ? s.change24h === null ? '24h change unavailable' : `${percent(s.change24h)} over 24h` : s.returnPct === null ? 'Period return unavailable' : `${percent(s.returnPct)} over observed period`}</p>
        </div>)}
      </div>
      {levels?.length ? <ul className="flex flex-wrap gap-x-4 text-sm" aria-label="Estimated chart levels">
        {levels.map(({ kind, price }) => <li key={kind} className="flex items-center gap-2">
          {price !== null && <span aria-hidden="true" className="w-5 border-t-2" style={{ borderColor: levelColors[kind], borderTopStyle: kind === 'support' ? 'dotted' : 'dashed' }} />}
          {marketLevelLabels[kind]} {price === null ? 'unavailable' : `estimate ${currency.format(price)}`}
        </li>)}
      </ul> : null}
      {drawing && <div>
        <canvas ref={canvas} role="img" aria-label={`${research.title}, ${comparison ? 'percentage return' : research.view === 'candles' ? 'USD candlestick' : 'USD price'} history`} className="h-40 w-full" />
        <label className="block text-xs text-graphite-400">
          Inspect observed samples
          <input aria-label="Select a timestamp in the chart" className="block w-full accent-amber-helm" type="range" min={0} max={100} value={cursor ?? 100} onChange={e => setCursor(Number(e.target.value))} />
        </label>
        <div className="flex flex-wrap gap-x-4 text-xs text-graphite-300">
          {series.map(s => {
            const t = start + (end - start) * ((cursor ?? 100) / 100)
            const p = s.values.reduce<typeof s.values[number] | undefined>((latest, value) => value.t <= t ? value : latest, undefined)
            const candle = s.candles?.find(c => c[0] === p?.t)
            return <span key={s.id}>{s.symbol.toUpperCase()} {p ? `${candle ? `O ${currency.format(candle[1])} · H ${currency.format(candle[2])} · L ${currency.format(candle[3])} · C ` : ''}${comparison ? percent(p.value) : currency.format(p.value)} · ${new Date(p.t).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—'}</span>
          })}
        </div>
      </div>}
      {research.series.map(s => s.metrics.length > 0 && (
        <dl key={s.id} className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
          {s.metrics.map(m => <div key={m.label}><dt className="text-xs text-graphite-400">{m.label}</dt><dd className="text-sm tabular-nums">{m.value === null ? '—' : m.unit === 'USD' ? currency.format(m.value) : m.unit === '%' ? percent(m.value) : count.format(m.value)}</dd></div>)}
        </dl>
      ))}
      <div className="space-y-1 text-xs text-graphite-400">
        {research.series.some(s => s.observations > 0) && <p>{research.series.map(s => `${s.symbol.toUpperCase()} ${s.observations} samples${s.intervalMinutes ? ` · ~${s.intervalMinutes} min intervals` : ''}`).join(' / ')}</p>}
        {research.limitations.map(s => <p key={s}>{s}</p>)}
        <p><a href="https://www.coingecko.com/en/api" className="underline">Data provided by CoinGecko</a>{research.updatedAt && ` · ${new Date(research.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`}</p>
      </div>
    </section>
  )
}

export function MarketBriefCard({ data }: { data: unknown }) {
  const parsed = marketBriefSchema.safeParse(data)
  if (!parsed.success) return null
  const brief = parsed.data
  return <section data-testid="ask-market-brief" className="w-full space-y-3 rounded-lg border border-graphite-700 p-3 sm:p-4" aria-label={brief.title}>
    <h2 className="text-base font-semibold">{brief.title}</h2>
    <ul className="divide-y divide-graphite-800">
      {brief.rows.map((row, index) => <li key={`${row.label}-${index}`} className="py-2 first:pt-0">
        <h3 className="text-sm font-medium">{row.label}</h3>
        <dl className="mt-1 flex flex-wrap gap-x-5 gap-y-1">{row.metrics.map(m => <div key={m.label}>
          <dt className="text-xs text-graphite-400">{m.label}</dt>
          <dd className="text-sm tabular-nums">{m.value === null ? '—' : m.unit === '%' ? percent(m.value) : m.unit === 'USD' ? currency.format(m.value) : count.format(m.value)}</dd>
        </div>)}</dl>
      </li>)}
    </ul>
    <p className="text-xs text-graphite-400">
      <a href={brief.source === 'GeckoTerminal' ? 'https://www.geckoterminal.com/' : 'https://www.coingecko.com/en/api'} className="underline">Data provided by {brief.source}</a>
      {brief.stale && ' · cached'}
      {brief.updatedAt && ` · ${new Date(brief.updatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`}
    </p>
  </section>
}
