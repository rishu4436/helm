'use client'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState } from 'react'
import { api, ApiError, setToken } from '@/lib/api'
import { TryDemoButton } from '../try-demo'

function LoginInner() {
  const router = useRouter()
  const q = useSearchParams()
  const [mode, setMode] = useState<'login' | 'register'>(q.get('mode') === 'register' ? 'register' : 'login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { setMode(q.get('mode') === 'register' ? 'register' : 'login') }, [q])

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr(null); setBusy(true)
    try {
      const r = await api<{ token: string }>(`/v1/auth/${mode}`, { method: 'POST', auth: false, body: mode === 'register' ? { email, password, displayName: name || undefined } : { email, password } })
      setToken(r.token)
      const next = q.get('next')
      router.push(next && next.startsWith('/') && !next.startsWith('//') ? next : '/ask')
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Something went wrong')
    } finally { setBusy(false) }
  }

  return (
    <div className="mx-auto mt-10 max-w-md space-y-5 sm:mt-16">
      <h1 className="text-3xl font-semibold tracking-tight">{mode === 'login' ? 'Sign in to HELM' : 'Create your HELM account'}</h1>
      <form onSubmit={submit} className="card space-y-4 p-5 sm:p-6">
          {mode === 'register' && <label className="block text-sm">Name<input className="input mt-1" value={name} onChange={e => setName(e.target.value)} autoComplete="name" /></label>}
          <label className="block text-sm">Email<input className="input mt-1" type="email" required value={email} onChange={e => setEmail(e.target.value)} autoComplete="email" name="email" /></label>
          <label className="block text-sm">Password<input className="input mt-1" type="password" required minLength={mode === 'register' ? 10 : 1} value={password} onChange={e => setPassword(e.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} name="password" /></label>
          {mode === 'register' && <p className="text-xs text-graphite-500">At least 10 characters. This is your HELM password only.</p>}
          {err && <p role="alert" className="text-sm text-down">{err}</p>}
          <button className="btn btn-amber w-full justify-center" disabled={busy} type="submit">{busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}</button>
          <button type="button" className="mx-auto block text-sm text-graphite-300 underline" disabled={busy} onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setErr(null) }}>
            {mode === 'login' ? 'Create an account' : 'Already have an account? Sign in'}
          </button>
      </form>
      <div className="flex flex-wrap items-center gap-3"><TryDemoButton className="btn btn-ghost" label="Try the demo" /><p className="text-sm text-graphite-300">No account needed.</p></div>
    </div>
  )
}
export default function Login() { return <Suspense><LoginInner /></Suspense> }
