'use client'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { getToken } from '@/lib/api'
import { HelmMark } from '../brand'

export default function PublicLayout({ children }: { children: React.ReactNode }) {
  const [authed, setAuthed] = useState(false)
  useEffect(() => { setAuthed(!!getToken()) }, [])
  return (
    <>
      <header className="sticky top-0 z-20 border-b border-graphite-800 bg-graphite-950/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-5">
          <Link href="/" className="flex items-center gap-2 font-semibold tracking-[0.18em]"><HelmMark size={24} /> HELM</Link>
          <Link className="btn btn-ghost" href={authed ? '/ask' : '/login'}>{authed ? 'Open HELM' : 'Sign in'}</Link>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-5 pb-24">{children}</main>
      <footer className="border-t border-graphite-800 px-5 py-6 text-center text-xs text-graphite-300">HELM supports demo, paper and sandbox trading.</footer>
    </>
  )
}
