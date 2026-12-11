'use client'

import dynamic from 'next/dynamic'
import { useState } from 'react'

const LandingDemo = dynamic(() => import('./demo').then(module => module.LandingDemo), {
  loading: () => <p role="status" className="text-sm text-graphite-300">Loading the glasses preview…</p>,
})

export function DemoPreview() {
  const [started, setStarted] = useState(false)
  return (
    <details className="rounded-xl border border-graphite-800 bg-graphite-900 px-4 py-3" onToggle={e => {
      if (e.currentTarget.open) setStarted(true)
    }}>
      <summary className="cursor-pointer text-sm font-medium">Preview the glasses controls</summary>
      <p className="my-4 text-sm text-graphite-300">Try the on-screen ring with sample data.</p>
      {started && <LandingDemo />}
    </details>
  )
}
