'use client'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { api, getToken, setToken } from '@/lib/api'
import type { Account } from '@/lib/types'
import { HelmMark } from './brand'

const PRIMARY = [{ href: '/ask', label: 'Ask HELM' }, { href: '/markets', label: 'Markets' }, { href: '/devices', label: 'Glasses' }]
const TOOLS = [
  { title: 'Your account', links: [
    { href: '/dashboard', label: 'Dashboard' }, { href: '/portfolio', label: 'Portfolio' }, { href: '/positions', label: 'Positions & orders' },
    { href: '/pulse', label: 'Activity & alerts' }, { href: '/history', label: 'History & receipts' }, { href: '/connect', label: 'Exchanges' },
  ] },
  { title: 'Trading & agents', links: [
    { href: '/terminal', label: 'Terminal' }, { href: '/protect', label: 'Trade-to-Protect' }, { href: '/shield', label: 'Shield & Compass' },
    { href: '/recipes', label: 'Recipes' }, { href: '/agents', label: 'Agent Studio' }, { href: '/agents/backtest', label: 'Backtest lab' }, { href: '/agents/replay', label: 'Replay demo' },
  ] },
  { title: 'Setup & diagnostics', links: [
    { href: '/vision', label: 'Glasses preview' }, { href: '/voice', label: 'Voice Studio' }, { href: '/settings', label: 'Settings' },
    { href: '/settings/ai', label: 'AI providers' }, { href: '/security', label: 'Security' }, { href: '/diagnostics', label: 'Diagnostics' },
  ] },
]

interface Shell { me: { email: string; displayName: string | null; guest?: boolean } | null; accounts: Account[]; reloadAccounts: () => Promise<void> }
const Ctx = createContext<Shell>({ me: null, accounts: [], reloadAccounts: async () => {} })
export const useShell = () => useContext(Ctx)

export function AppShell({ children }: { children: React.ReactNode }) {
  const path = usePathname()
  const router = useRouter()
  const [ready, setReady] = useState(false)
  const [me, setMe] = useState<Shell['me']>(null)
  const [accounts, setAccounts] = useState<Account[]>([])
  const reloadAccounts = useCallback(async () => { try { setAccounts((await api<{ accounts: Account[] }>('/v1/accounts')).accounts) } catch { /* each page shows its own errors */ } }, [])
  useEffect(() => {
    if (!getToken()) { router.replace(`/login?next=${encodeURIComponent(path)}`); return }
    setReady(true)
  }, [router, path])
  useEffect(() => {
    if (!ready) return
    api<{ user: Shell['me'] }>('/v1/me').then(r => setMe(r.user)).catch(() => { if (!getToken()) router.replace('/login') })
    reloadAccounts()
  }, [ready, router, reloadAccounts])
  if (!ready) return null
  return (
    <Ctx.Provider value={{ me, accounts, reloadAccounts }}>
      <div className="min-h-screen">
        <header className="sticky top-0 z-20 border-b border-graphite-800 bg-graphite-950/95 backdrop-blur">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 lg:px-8">
            <Link href="/ask" className="flex items-center gap-2 text-sm font-semibold tracking-[0.18em]" aria-label="HELM home"><HelmMark size={23} /> HELM</Link>
            <nav aria-label="Main" className="order-last flex w-full gap-1 border-t border-graphite-800 pt-2 sm:order-none sm:w-auto sm:border-0 sm:pt-0">
              {PRIMARY.map(item => <Link key={item.href} href={item.href} aria-current={path === item.href ? 'page' : undefined}
                className={`rounded-lg px-3 py-2 text-sm font-medium ${path === item.href ? 'bg-amber-helm/12 text-amber-helm' : 'text-graphite-300 hover:bg-graphite-850 hover:text-graphite-100'}`}>{item.label}</Link>)}
            </nav>
            <div className="flex items-center gap-3">
              <span data-testid={me?.guest ? 'guest-banner' : undefined} className="text-xs text-graphite-300">{me?.guest ? 'SIMULATED demo' : 'Demo only'}</span>
              <details key={path} className="relative" onKeyDown={e => {
                if (e.key === 'Escape') { e.currentTarget.open = false; e.currentTarget.querySelector('summary')?.focus() }
              }}>
                <summary className="btn btn-ghost cursor-pointer list-none px-3 py-2">More tools <span aria-hidden="true">▾</span></summary>
                <div className="absolute right-0 top-full z-30 mt-2 max-h-[65vh] w-[min(21rem,calc(100vw-2rem))] overflow-auto rounded-xl border border-graphite-700 bg-graphite-900 p-3 shadow-2xl">
                  <nav aria-label="More tools">
                    {TOOLS.map(group => <div key={group.title} className="mb-3">
                      <h2 className="px-2 py-1 text-xs font-semibold text-graphite-300">{group.title}</h2>
                      <ul className="grid grid-cols-2 gap-1">{group.links.map(item => <li key={item.href}><Link href={item.href} aria-current={path === item.href ? 'page' : undefined} className={`nav-link ${path === item.href ? 'active' : ''}`}>{item.label}</Link></li>)}</ul>
                    </div>)}
                  </nav>
                  <button className="btn btn-quiet w-full justify-start border-t border-graphite-800" onClick={async () => {
                    try { await api('/v1/auth/logout', { method: 'POST' }) } catch { /* session may have expired */ }
                    setToken(null)
                    router.push('/login')
                  }}>Sign out</button>
                </div>
              </details>
            </div>
          </div>
        </header>
        <main className="mx-auto max-w-7xl px-4 py-6 sm:py-9 lg:px-8">{children}</main>
      </div>
    </Ctx.Provider>
  )
}
