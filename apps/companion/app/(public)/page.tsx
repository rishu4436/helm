import Link from 'next/link'
import { DemoPreview } from './demo-preview'
import { TryDemoButton } from './try-demo'

export default function Landing() {
  return (
    <div className="mx-auto max-w-4xl space-y-16 pt-12 sm:pt-20">
      <section aria-labelledby="intro" className="grid gap-9 md:grid-cols-[1.2fr_1fr] md:items-center">
        <div>
          <h1 id="intro" className="max-w-xl text-4xl font-semibold leading-[1.08] tracking-tight sm:text-5xl">Ask for a chart. <span className="text-amber-helm">See it at a glance.</span></h1>
          <p className="mt-4 max-w-lg text-base leading-relaxed text-graphite-300 sm:text-lg">Check crypto prices, mark chart levels, and ask follow-up questions in your browser or on Even G2 glasses.</p>
          <div className="mt-7 flex flex-wrap items-start gap-3">
            <TryDemoButton label="Try HELM" />
            <Link href="/login?mode=register" className="btn btn-ghost">Create account</Link>
          </div>
          <p className="mt-3 text-sm text-graphite-300">The demo opens in your browser without an account or exchange keys.</p>
        </div>
        <div className="rounded-2xl border border-graphite-700 bg-graphite-900 p-5 sm:p-6">
          <h2 className="text-sm font-semibold text-graphite-100">Try this conversation</h2>
          <ol className="mt-4 space-y-2 text-sm">
            <li className="rounded-lg bg-graphite-850 px-3 py-3">“Show me Bitcoin’s chart for seven days.”</li>
            <li className="rounded-lg bg-graphite-850 px-3 py-3">“Mark resistance.”</li>
            <li className="rounded-lg bg-graphite-850 px-3 py-3">“Make it 30 days.”</li>
          </ol>
          <p className="mt-4 text-sm text-graphite-300">Each follow-up uses the chart you just opened.</p>
        </div>
      </section>
      <section id="demo" className="scroll-mt-24 space-y-4 border-t border-graphite-800 pt-7">
        <h2 className="text-xl font-semibold">Explore HELM</h2>
        <DemoPreview />
        <div className="flex flex-wrap items-center gap-4">
          <TryDemoButton className="btn btn-ghost" label="Try an agent replay" to="/agents/replay" testId="try-basic-replay" />
          <Link href="/login" className="text-sm text-graphite-300 underline">Sign in to pair your glasses</Link>
        </div>
      </section>
    </div>
  )
}
