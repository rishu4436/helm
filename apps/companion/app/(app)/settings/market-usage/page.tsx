'use client'

import { useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { useApi } from '@/lib/hooks'
import { Btn, Card, PageHeader } from '../../../ui'

interface Usage {
  month: string
  enabled: boolean
  budgetWarning: boolean
  configuredBudget: number
  configuredRequestsUsed: number
  configuredRequestsRemaining: number
  configuredRateLimit: number
  circuitOpen: boolean
  counters: { cacheHits: number; coalesced: number; staleServed: number; requests: number; failures: number; throttled: number }
  upstream: { asOf: string; limits: { plan: string; monthly_call_credit: number; current_remaining_monthly_calls: number; current_total_monthly_calls: number; rate_limit_request_per_minute: number } } | null
  upstreamError: boolean
  features: Array<{ name: string; count: number }>
  users: Array<{ userId: string; count: number }>
}

const format = new Intl.NumberFormat('en-US')

export default function MarketUsage() {
  const overview = useApi<Usage>('/v1/admin/market-usage')
  const [verified, setVerified] = useState<Usage | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const data = verified ?? overview.data

  async function refresh() {
    setBusy(true); setFailure(null)
    try {
      const next = await api<Usage>('/v1/admin/market-usage?verify=true')
      setVerified(next)
      if (next.upstreamError) setFailure('CoinGecko usage is unavailable at the moment.')
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : 'Could not refresh usage.')
    } finally { setBusy(false) }
  }

  return <div className="space-y-4">
    <PageHeader title="Market data usage" subtitle="CoinGecko request budget and provider health." />
    {!data ? <p role="status">{overview.error ? 'Market usage is available to HELM operators.' : 'Loading usage…'}</p> : <>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title={`HELM budget · ${data.month} UTC`}>
          <p className="text-2xl tabular-nums">{format.format(data.configuredRequestsUsed)} / {format.format(data.configuredBudget)}</p>
          <p className="text-sm text-graphite-400">{format.format(data.configuredRequestsRemaining)} local request reservations remaining. HELM counts attempts before calling CoinGecko.</p>
          {data.budgetWarning && <p className="mt-2 text-sm text-amber-helm" role="status">At least 80% of the HELM budget is reserved.</p>}
        </Card>
        <Card title="CoinGecko account" action={<Btn onClick={refresh} busy={busy} disabled={!data.enabled}>Check upstream</Btn>}>
          <p className="text-sm">{data.enabled ? data.circuitOpen ? 'Requests temporarily paused' : 'Market data enabled' : 'Market data disabled'}</p>
          {data.upstream && <div className="mt-2 text-sm text-graphite-300">
            <p>{data.upstream.limits.plan} · {format.format(data.upstream.limits.current_remaining_monthly_calls)} credits remaining</p>
            <p>Verified {new Date(data.upstream.asOf).toLocaleString()}</p>
          </div>}
          {failure && <p role="alert" className="mt-2 text-sm text-down">{failure}</p>}
        </Card>
      </div>
      <Card title="API instance counters">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {Object.entries({ 'Cache hits': data.counters.cacheHits, 'Coalesced requests': data.counters.coalesced, 'Stale responses': data.counters.staleServed, 'Outbound requests': data.counters.requests, Failures: data.counters.failures, 'Upstream rate limits': data.counters.throttled }).map(([label, value]) =>
            <div key={label}><dt className="text-xs text-graphite-400">{label}</dt><dd className="text-lg tabular-nums">{format.format(value)}</dd></div>)}
        </dl>
      </Card>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Requests by feature"><UsageRows rows={data.features.map(r => ({ label: r.name, count: r.count }))} /></Card>
        <Card title="Highest usage by account"><UsageRows rows={data.users.map(r => ({ label: r.userId, count: r.count }))} /></Card>
      </div>
    </>}
  </div>
}

function UsageRows({ rows }: { rows: Array<{ label: string; count: number }> }) {
  return rows.length ? <table className="w-full text-left text-sm"><thead><tr><th scope="col">Name</th><th scope="col" className="text-right">Requests</th></tr></thead>
    <tbody>{rows.map(r => <tr key={r.label} className="border-t border-graphite-800"><td className="break-all py-2">{r.label}</td><td className="text-right tabular-nums">{format.format(r.count)}</td></tr>)}</tbody>
  </table> : <p className="text-sm text-graphite-400">No requests in the current month.</p>
}
