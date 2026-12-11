import { describe, expect, it } from 'vitest'
import { Controller, type Host, type Input } from './controller'
import { SampleBackend } from './sample'
import { validateSpec, utf8Len, type ScreenSpec } from '../layout'
import { sanitize, type RenderAck } from '../render'
import { toInput } from './events'

function rig(opts: { kind?: 'sample' | 'practice'; failKey?: string; backend?: SampleBackend; slow?: boolean } = {}) {
  let t = Date.parse('2026-11-25T10:00:00Z')
  const shown: ScreenSpec[] = []
  const logs: string[] = []
  let gen = 0
  const host: Host = {
    render: async spec => {
      const s = sanitize(spec)
      shown.push(s)
      const errs = validateSpec(s)
      if (errs.length) throw new Error(`${s.key}: ${errs.join('; ')}`)
      const ok = s.key !== opts.failKey
      const ack: RenderAck = { ok, key: s.key, bind: s.bind, generation: ++gen, mode: ok ? 'rebuild' : 'failed', degraded: false, images: [], ms: 1 }
      return ack
    },
    exit: () => logs.push('EXIT'),
    log: m => logs.push(m),
    now: () => t,
    // slow: the 350 ms loading screen fires at once, as on a real network
    setTimeout: (fn: () => void) => { if (opts.slow) fn(); return null }, clearTimeout: () => undefined, setInterval: () => null, clearInterval: () => undefined,
  }
  const b = opts.backend ?? new SampleBackend(opts.kind ?? 'sample', {}, () => t)
  const c = new Controller(b, host)
  c.practiceFactory = () => new SampleBackend('practice', {}, () => t)
  const last = () => shown[shown.length - 1]!
  const list = () => last().lists?.find(l => l.capture)?.items ?? []
  const idxOf = (re: RegExp) => { const i = list().findIndex(x => re.test(x)); if (i < 0) throw new Error(`no item ${re} in ${last().key}: ${list().join(' | ')}`); return i }
  const tap = (re: RegExp) => c.input({ kind: 'tap', source: 'list', index: idxOf(re) })
  const send = (i: Input) => c.input(i)
  return { c, b, host, shown, logs, last, list, tap, send, idxOf, advance: (ms: number) => { t += ms } }
}

describe('controller · shared navigation', () => {
  it('Home refresh does not redraw (and reset the highlight) while the user is navigating; it redraws once idle', async () => {
    const r = rig(); await r.c.start()
    const n0 = r.shown.length
    await r.send({ kind: 'swipe', dir: 'down' })
    r.advance(15_000); await r.c.current!.onTick!()
    expect(r.shown.length).toBe(n0)
    r.advance(15_000); await r.c.current!.onTick!()
    expect(r.shown.length).toBe(n0 + 1)
    expect(r.c.current?.name).toBe('home')
  })
  it('Home refresh keeps list labels stable (no firmware list rebuild) unless the rows change or a minute passes', async () => {
    const r = rig(); await r.c.start()
    r.advance(61_000); await r.c.current!.onTick!() // first refresh stamps the labels
    const before = r.list().join('|')
    r.advance(25_000); await r.c.current!.onTick!()
    expect(r.list().join('|')).toBe(before)
  })
  it('starts on an adaptive Home that leads with the no-stop alert', async () => {
    const r = rig(); await r.c.start()
    expect(r.c.current?.name).toBe('home')
    expect(r.last().key).toBe('home-risk')
    expect(r.list()[0]).toMatch(/^! BTC LONG on Bybit has no stop/)
  })
  it('every rendered screen is valid, list labels fit 63 bytes and view items align with the drawn list', async () => {
    const r = rig(); await r.c.start()
    const walk: RegExp[] = [/^Portfolio/]
    for (const w of walk) await r.tap(w)
    await r.send({ kind: 'double' })
    await r.tap(/^Markets/); await r.tap(/^BTC/); await r.tap(/Compare venues/); await r.send({ kind: 'double' }); await r.send({ kind: 'double' }); await r.send({ kind: 'double' })
    await r.tap(/^More/); await r.tap(/^Settings/); await r.tap(/^Mode/)
    expect(r.c.prefs.mode).toBe('pro')
    for (const s of r.shown) for (const l of s.lists ?? []) for (const it of l.items) expect(utf8Len(it)).toBeLessThanOrEqual(63)
    expect(r.logs.filter(l => l.includes('item mismatch'))).toEqual([])
  })
  it('protect flow: alert → add stop → review → confirm (Cancel first) → receipt; Home is no longer in risk mode', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^! BTC LONG/)
    expect(r.c.current?.name).toBe('event')
    await r.tap(/Add protection/)
    expect(r.c.current?.name).toBe('protect-pick')
    await r.tap(/Stop 3%/)
    expect(r.c.current?.name).toBe('review')
    await r.tap(/Continue to confirm/)
    expect(r.c.current?.name).toBe('confirm')
    expect(r.list()[0]).toBe('Cancel')
    expect(r.list()[1]).toMatch(/^Confirm/)
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.current?.name).toBe('receipt')
    await r.tap(/^Home/)
    expect(r.last().key).not.toBe('home-risk')
  })
  it('Cancel on the confirmation returns to where the user started and sends nothing', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Add protection/); await r.tap(/Stop 2%/); await r.tap(/Continue to confirm/)
    await r.send({ kind: 'tap', source: 'list', index: 0 })
    expect(r.c.current?.name).toBe('protect-pick')
    expect(await r.b.receipts()).toHaveLength(0)
  })
  it('a tap that is not a list selection (sys/text tap) never confirms', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Add protection/); await r.tap(/Stop 2%/); await r.tap(/Continue to confirm/)
    await r.send({ kind: 'tap', source: 'sys' }); await r.send({ kind: 'tap', source: 'text' })
    expect(r.c.current?.name).toBe('confirm')
    expect(await r.b.receipts()).toHaveLength(0)
  })
  it('confirmation is disabled when the confirm screen was not drawn (render ack failed)', async () => {
    const r = rig({ failKey: 'confirm' }); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Add protection/); await r.tap(/Stop 2%/); await r.tap(/Continue to confirm/)
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.stats.confirmRejected).toBe(1)
    expect(await r.b.receipts()).toHaveLength(0)
    expect(r.c.current?.name).toBe('recovery')
  })
  it('an expired preview cannot be confirmed; the user is offered a fresh preview and back skips the stale review', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Add protection/); await r.tap(/Stop 2%/); await r.tap(/Continue to confirm/)
    r.advance(46_000)
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(await r.b.receipts()).toHaveLength(0)
    expect(r.list()[0]).toBe('Prepare a fresh preview')
    await r.tap(/fresh preview/)
    expect(r.c.current?.name).toBe('review')
    await r.send({ kind: 'double' })
    expect(r.c.current?.name).not.toBe('review')
    expect(r.c.current?.name).not.toBe('confirm')
  })
  it('a proposal is single-use: after the receipt, back never returns into the used confirmation', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Add protection/); await r.tap(/Stop 2%/); await r.tap(/Continue to confirm/)
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    await r.send({ kind: 'double' })
    expect(['home']).toContain(r.c.current?.name)
    expect(await r.b.receipts()).toHaveLength(1)
  })
  it('input is ignored while a preview is loading (rapid taps produce one proposal)', async () => {
    const b = new SampleBackend('sample')
    let release!: () => void
    const orig = b.protectPreview.bind(b)
    let calls = 0
    b.protectPreview = async x => { calls++; await new Promise<void>(res => { release = res }); return orig(x) }
    const r = rig({ backend: b }); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Add protection/)
    const first = r.tap(/Stop 2%/)
    await r.send({ kind: 'tap', source: 'list', index: 1 }); await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.stats.ignoredBusy).toBe(2)
    release(); await first
    expect(calls).toBe(1)
    expect(r.c.current?.name).toBe('review')
  })
  it('manual order builder asks only what is unknown, then previews', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Trade/)
    expect(r.c.current?.name).toBe('build-asset')
    await r.tap(/^ETH/)
    expect(r.c.current?.name).toBe('build-account')
    await r.tap(/^Binance/)
    expect(r.c.current?.name).toBe('build-product') // market + direction in one step
    expect(r.list()).toEqual(expect.arrayContaining([expect.stringMatching(/^Buy ETH/), expect.stringMatching(/^Short/)]))
    await r.tap(/^Buy ETH/)
    await r.tap(/^\$50$/)
    expect(r.c.current?.name).toBe('review')
    expect(r.last().texts.find(t => t.name === 'body')!.text).toMatch(/BUY .* ETH/)
  })
  it('context defaults (§16): after a confirmed order its asset, account, market type and size are listed FIRST but still chosen by the user', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Trade/); await r.tap(/^ETH/); await r.tap(/^Binance/); await r.tap(/^Buy ETH/); await r.tap(/^\$50$/)
    await r.tap(/^Continue to confirm/)
    expect(r.c.current?.name).toBe('confirm')
    expect(r.list()[0]).toBe('Cancel')
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.current?.name).toBe('receipt')
    expect(r.c.prefs.lastOrder).toMatchObject({ asset: 'ETH', product: 'spot', side: 'BUY' })
    expect(r.c.prefs.recentSizes?.[0]).toBe('50')
    await r.send({ kind: 'double' })
    await r.tap(/^Trade/)
    expect(r.list()[0]).toMatch(/^ETH/)
    await r.tap(/^ETH/)
    expect(r.c.current?.name).toBe('build-account') // never auto-picked when several accounts fit
    expect(r.list()[0]).toMatch(/^Binance.*last used/)
    await r.tap(/^Binance/)
    expect(r.list()[0]).toMatch(/^Buy ETH/)
    await r.tap(/^Buy ETH/)
    expect(r.list()[0]).toBe('$50 · recent')
  })
  it('market screen compares venues inline; Activity lists the last receipt first', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Markets/); await r.tap(/^ETH/)
    expect(r.last().texts.find(t => t.name === 'body')!.text).toMatch(/Tightest: Binance 0\.2 bp\nthen OKX 0\.4 bp · Bybit 0\.6 bp/)
    await r.send({ kind: 'double' }); await r.send({ kind: 'double' })
    await r.tap(/^Activity/)
    expect(r.list().some(x => /^Last receipt/.test(x))).toBe(false) // no orders yet → no fake row
    const p = await r.b.preview({ accountId: 's-bin', asset: 'BTC', product: 'spot', side: 'BUY', notional: '25' }); await r.b.confirm(p, 'k1')
    await r.send({ kind: 'double' }); await r.tap(/^Activity/)
    expect(r.list()[0]).toMatch(/^Last receipt · BUY BTC · FILLED/)
    await r.tap(/^Last receipt/)
    expect(r.c.current?.name).toBe('receipt')
  })
  it('position actions: reduce 50% is a reduce-only close-side preview', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Positions|^Portfolio/)
    if (r.c.current?.name !== 'positions') await r.tap(/^Positions/)
    await r.tap(/^ETH SHORT/)
    expect(r.c.current?.name).toBe('focus')
    await r.tap(/^Reduce 50%/)
    expect(r.c.current?.name).toBe('review')
    const body = r.last().texts.find(t => t.name === 'body')!.text
    expect(body).toMatch(/Only reduces or closes, never adds/)
    expect(body).toMatch(/^BUY/)
  })
  it('positions and holdings paginate instead of truncating', async () => {
    const b = new SampleBackend('sample')
    const p0 = b.portfolio.bind(b)
    b.portfolio = async () => { const r = await p0(); r.portfolio.holdings = Array.from({ length: 40 }, (_, i) => ({ accountId: 's-bin', asset: `A${i}`, total: '1', free: '1', locked: '0', valueUsd: String(100 + i) })); return r }
    const r = rig({ backend: b }); await r.c.start()
    await r.tap(/^Portfolio/); await r.tap(/^Holdings/)
    expect(r.list().length).toBeLessThanOrEqual(20)
    expect(r.list().some(x => /^Next page 2\/3/.test(x))).toBe(true)
    await r.tap(/^Next page/); await r.tap(/^Next page/)
    expect(r.list().some(x => /Previous page/.test(x))).toBe(true)
  })
  it('Quick Deck: swipe moves between cards, tap opens the destination, double-tap returns home', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Quick Deck/)
    const first = r.last().key
    await r.send({ kind: 'swipe', dir: 'down' })
    expect(r.last().key).not.toBe(first)
    await r.send({ kind: 'swipe', dir: 'up' })
    expect(r.last().key).toBe(first)
    await r.send({ kind: 'double' })
    expect(r.c.current?.name).toBe('home')
  })
  it('double-tap on Home asks the host to exit (system exit dialog)', async () => {
    const r = rig(); await r.c.start()
    await r.send({ kind: 'double' })
    expect(r.logs).toContain('EXIT')
  })
})

describe('push-to-talk', () => {
  it('routes release during microphone startup once and submits only the captured utterance', async () => {
    const r = rig()
    let ready!: (value: boolean) => void
    let starts = 0, stops = 0, asks = 0
    const originalAsk = r.b.ask.bind(r.b)
    r.b.ask = async input => { asks++; expect(input).toEqual({ audioBase64: 'captured-voice-test-fixture', sampleRate: 16000 }); return originalAsk({ transcript: "What's my portfolio worth?" }, null) }
    r.host.mic = {
      start: () => { starts++; return new Promise(resolve => { ready = resolve }) },
      stop: async () => { stops++; return { audioBase64: 'captured-voice-test-fixture', sampleRate: 16000 } },
    }
    await r.c.start()
    const start = r.send({ kind: 'hold' })
    await r.send({ kind: 'hold' })
    const release = r.send({ kind: 'release' })
    await r.send({ kind: 'release' })
    ready(true)
    await Promise.all([start, release])
    expect([starts, stops, asks]).toEqual([1, 1, 1])
    expect(r.c.current?.name).toBe('ask-answer')
  })

  it('discards audio when the app leaves the foreground', async () => {
    const r = rig()
    let stops = 0
    r.host.mic = { start: async () => true, stop: async () => { stops++; return { audioBase64: 'unused', sampleRate: 16000 } } }
    r.b.ask = async () => { throw new Error('A cancelled recording must not leave the device') }
    await r.c.start()
    await r.send({ kind: 'hold' })
    await r.c.cancelVoice()
    await r.send({ kind: 'release' })
    expect(stops).toBe(1)
    expect(r.c.current?.name).toBe('home')
  })
})

describe('controller · contextual voice', () => {
  it('"close half of this position" binds to the focused position', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^! BTC LONG/); await r.tap(/Open position/)
    expect(r.c.current?.name).toBe('focus')
    await r.tap(/^Voice/)
    await r.tap(/Close half of this position/)
    expect(r.c.current?.name).toBe('heard')
    expect(r.list()[0]).toMatch(/^Preview: REDUCE 50% BTC PERP/)
    await r.tap(/^Preview/)
    expect(r.c.current?.name).toBe('review')
  })
  it('an ambiguous order asks which account instead of guessing', async () => {
    const r = rig(); await r.c.start()
    await r.c.say('prepare a 50 dollar BTC buy')
    expect(r.c.current?.name).toBe('heard')
    expect(r.list().slice(0, 3).every(x => /sample/.test(x))).toBe(true)
    await r.tap(/^Bybit/)
    expect(r.list()[0]).toMatch(/^Preview: BUY \$50 BTC SPOT · Bybit/)
  })
  it('"make it 25 dollars instead" edits the current draft', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Trade/); await r.tap(/^ETH/); await r.tap(/^Binance/); await r.tap(/^Buy ETH/); await r.tap(/^\$50$/)
    await r.tap(/Change by voice/)
    await r.tap(/Make it 25 dollars instead/)
    expect(r.list()[0]).toMatch(/\$25 ETH/)
  })
  it('read-only commands navigate; nothing is proposed', async () => {
    const r = rig(); await r.c.start()
    await r.c.say('show my bybit account')
    expect(r.list()[0]).toMatch(/^Open: Show Bybit/)
    await r.tap(/^Open/)
    expect(r.c.current?.name).toBe('account-s-byb')
  })
  it('withdrawals are rejected', async () => {
    const r = rig(); await r.c.start()
    await r.c.say('withdraw all my bitcoin')
    expect(r.list()[0]).toBe('Try again')
  })
})

describe('controller · onboarding practice', () => {
  it('practice mode uses sample data and finishing returns to the real backend', async () => {
    const r = rig(); await r.c.start()
    r.c.prefs.onboarding.completedAt = null
    await r.c.replaceRoot(r.c.onboardWelcomeView())
    await r.tap(/^Try HELM/)
    expect(r.c.current?.name).toBe('ob-gesture-0')
    await r.send({ kind: 'swipe', dir: 'down' })
    await r.send({ kind: 'tap', source: 'sys' })
    await r.send({ kind: 'double' })
    await r.send({ kind: 'tap', source: 'sys' })
    expect(r.c.current?.name).toBe('ob-practice')
    await r.tap(/Start practice/)
    expect(r.c.backend.kind).toBe('practice')
    expect(r.list()[0]).toMatch(/Finish practice/)
    await r.tap(/Finish practice/)
    expect(r.c.backend.kind).toBe('sample')
    expect(r.c.current?.name).toBe('ob-finish')
  })
})

describe('controller · cancel feedback', () => {
  it('Cancel on the confirm screen returns and says nothing was sent, once', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Trade/); await r.tap(/^ETH/)
    while (r.c.current?.name?.startsWith('build-')) await r.send({ kind: 'tap', source: 'list', index: 0 })
    expect(r.c.current?.name).toBe('review')
    {
      const i = r.list().findIndex(x => /^Cancel/.test(x)); await r.send({ kind: 'tap', source: 'list', index: i })
      expect(r.last().texts.find(t => t.name === 'footer')?.text).toMatch(/Canceled · nothing was sent/)
      await r.send({ kind: 'swipe', dir: 'down' })
    }
  })
})

describe('controller · back stack after a slow load', () => {
  it('Back from a screen opened behind a loading screen returns to the screen it was opened from, not Home', async () => {
    const r = rig({ slow: true }); await r.c.start()
    await r.tap(/^Portfolio/)
    const from = r.c.current?.name
    expect(from).toMatch(/^portfolio-/)
    await r.tap(/^Holdings/)
    expect(r.c.current?.name).toMatch(/^holdings/)
    await r.send({ kind: 'double' })
    expect(r.c.current?.name).toBe(from)
  })
})

describe('controller · flow 1 (new user) end to end', () => {
  it('Welcome → gestures → practice Home → Portfolio → position detail → simulated practice order → receipt → finish', async () => {
    const r = rig(); await r.c.start()
    r.c.prefs.onboarding.completedAt = null
    await r.c.replaceRoot(r.c.onboardWelcomeView())
    expect(r.last().key).toBe('ob-welcome')
    await r.tap(/^Try HELM/)
    await r.send({ kind: 'swipe', dir: 'down' }); await r.send({ kind: 'tap', source: 'sys' }); await r.send({ kind: 'double' }); await r.send({ kind: 'tap', source: 'sys' })
    await r.tap(/Start practice/)
    expect(r.c.backend.kind).toBe('practice')
    expect(r.last().texts.map(t => t.text).join(' ')).toMatch(/PRACTICE|practice/)
    await r.tap(/^Portfolio/)
    expect(r.c.current?.name).toMatch(/^portfolio-/)
    await r.tap(/^Positions/)
    await r.tap(/BTC LONG/)
    expect(r.c.current?.name).toBe('focus')
    await r.tap(/^Reduce 50%|^Close half|Reduce/)
    if (r.c.current?.name !== 'review') await r.tap(/^Continue|^Preview/)
    expect(r.c.current?.name).toBe('review')
    await r.tap(/^Continue to confirm|^Review findings/)
    if (r.c.current?.name === 'findings') await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.current?.name).toBe('confirm')
    expect(r.list()[0]).toBe('Cancel')
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.current?.name).toBe('receipt')
    expect(r.last().texts.map(t => t.text).join(' ')).toMatch(/SIMULATED/)
    await r.tap(/^Finish practice/)
    expect(r.c.backend.kind).toBe('sample')
    expect(r.c.current?.name).toBe('ob-finish')
    expect(r.c.prefs.onboarding.stage).toBe('done')
  })
})

describe('events · Even Hub envelope mapping', () => {
  it('maps list taps with index, text scrolls to swipes, double-taps and lifecycle', () => {
    expect(toInput({ listEvent: { currentSelectItemIndex: 2, currentSelectItemName: 'X' } })).toEqual({ kind: 'tap', source: 'list', index: 2, name: 'X' })
    expect(toInput({ listEvent: {} })).toEqual({ kind: 'tap', source: 'list', index: 0, name: undefined })
    expect(toInput({ textEvent: { eventType: 1 } })).toEqual({ kind: 'swipe', dir: 'up' })
    expect(toInput({ textEvent: { eventType: 2 } })).toEqual({ kind: 'swipe', dir: 'down' })
    expect(toInput({ sysEvent: { eventType: 3 } })).toEqual({ kind: 'double' })
    expect(toInput({ sysEvent: {} })).toEqual({ kind: 'tap', source: 'sys' })
    expect(toInput({ sysEvent: { eventType: 7 } })).toBe('exit')
    expect(toInput({ listEvent: { eventType: 1 } })).toBeNull()
  })
})

describe('controller · HELM Agents on G2', () => {
  it('Home surfaces an agent opportunity; review builds a fresh preview and needs the normal explicit confirm', async () => {
    const r = rig(); await r.c.start()
    expect(r.list().some(x => /^Agents · 1 to review/.test(x))).toBe(true)
    await r.tap(/^Agents · 1 to review/)
    expect(r.c.current?.name).toBe('agents')
    expect(r.list()[0]).toMatch(/^Review: BUY BTC \$50 · BTC breakout/)
    await r.tap(/^Review: BUY BTC/)
    expect(r.c.current?.name).toBe('agent-proposal')
    expect(r.last().texts.find(t => t.name === 'body')?.text).toMatch(/No order placed/)
    expect(await r.b.receipts()).toHaveLength(0)
    await r.tap(/Get fresh preview/)
    expect(r.c.current?.name).toBe('review')
    await r.tap(/Continue to confirm/)
    expect(r.c.current?.name).toBe('confirm')
    expect(r.list()[0]).toBe('Cancel')
    await r.send({ kind: 'tap', source: 'list', index: 1 })
    expect(r.c.current?.name).toBe('receipt')
    expect(await r.b.receipts()).toHaveLength(1)
  })
  it('pause / resume an agent and pause all from the glasses; every screen stays within SDK limits', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Agents/)
    await r.tap(/Missing-stop guardian/)
    expect(r.c.current?.name).toBe('agent')
    await r.tap(/Pause this agent/)
    expect(r.list()[0]).toBe('Resume this agent')
    await r.tap(/Resume this agent/)
    await r.send({ kind: 'double' })
    await r.tap(/Pause all agents/)
    expect(r.c.current?.name).toBe('agents-paused')
    const s = await r.b.agents()
    expect(s.active).toBe(0)
    for (const sp of r.shown) for (const l of sp.lists ?? []) for (const it of l.items) expect(utf8Len(it)).toBeLessThanOrEqual(63)
  })
  it('P1-3: Ask HELM can only PROPOSE pausing agents; the user confirms on the glasses (Guardian needs a second confirm)', async () => {
    const r = rig(); await r.c.start()
    await r.c.ask({ transcript: 'pause all agents' })
    expect(r.c.current?.name).toBe('ask-answer')
    expect((await r.b.agents()).active).toBe(2) // nothing changed by the assistant
    await r.tap(/^Confirm: Pause all/)
    expect(r.c.current?.name).toBe('ask-guardian-confirm') // guardian included → explicit second confirm
    expect((await r.b.agents()).active).toBe(2)
    await r.tap(/^Pause Guardian/)
    expect(r.c.current?.name).toBe('agents-paused')
    expect((await r.b.agents()).active).toBe(0)
  })
  it('Ask HELM on G2: draft an agent by voice phrase, approve it, follow up, and prepare an order that still needs explicit confirm', async () => {
    const r = rig(); await r.c.start()
    await r.tap(/^Agents/)
    await r.tap(/^Ask HELM/)
    expect(r.c.current?.name).toBe('ask-examples') // no mic in tests → typed phrases
    await r.tap(/Alert me when ETH/)
    expect(r.c.current?.name).toBe('ask-answer')
    expect(r.last().texts.find(t => t.name === 'note')?.text).toMatch(/Drafted/)
    await r.tap(/Approve & start/)
    expect(r.c.current?.name).toBe('ask-agent-saved')
    expect((await r.b.agents()).agents.some(a => a.name === 'ETH below 2500' && a.status === 'ACTIVE')).toBe(true)
    await r.send({ kind: 'double' })
    await r.c.ask({ transcript: 'Buy 50 dollars of BTC' })
    expect(r.list()[0]).toBe('Review the prepared order')
    expect(await r.b.receipts()).toHaveLength(0)
    await r.tap(/Review the prepared order/)
    expect(r.c.current?.name).toBe('review')
    expect(await r.b.receipts()).toHaveLength(0) // nothing executes without the confirm step
    for (const sp of r.shown) for (const l of sp.lists ?? []) for (const it of l.items) expect(utf8Len(it)).toBeLessThanOrEqual(63)
  })
  it('Ask HELM masks dollar amounts in privacy mode and keeps conversation context for follow-ups', async () => {
    const r = rig(); await r.c.start()
    await r.b.savePrefs({ privacy: true }); await r.c.refresh(true)
    await r.c.ask({ transcript: "What's my portfolio worth?" })
    expect(r.last().texts.find(t => t.name === 'note')?.text).toMatch(/\$\*\*\*/)
    expect(r.last().texts.find(t => t.name === 'note')?.text).not.toMatch(/\$\d/)
    expect(r.list()).toContain('Ask a follow-up')
  })
  it('opens the chart directly and keeps its conversation until the user starts a new one', async () => {
    const r = rig(); await r.c.start()
    const ids: Array<string | null> = []
    r.b.ask = async (_input, id) => {
      ids.push(id)
      return { conversationId: 'market-thread', text: 'Bitcoin', engine: 'deterministic', provider: null, model: null, fallback: null,
        cards: [{ kind: 'market', data: { title: 'Bitcoin', view: 'chart', source: 'CoinGecko', days: 7, updatedAt: null, stale: false, limitations: [],
          series: [{ id: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', price: 2, change24h: null, returnPct: null, intervalMinutes: null, observations: 2, points: [[1, 1], [2, 2]], metrics: [] }] } }] }
    }
    const initial = r.shown.length
    await r.c.ask({ transcript: 'Bitcoin chart' })
    expect(r.shown.slice(initial).map(spec => spec.key)).toEqual(['ask-market-0'])
    r.advance(600_001)
    await r.c.ask({ transcript: 'Make it thirty days' })
    expect(ids).toEqual([null, 'market-thread'])
    await r.c.back()
    await r.tap(/New conversation/)
    await r.tap(/Bitcoin/)
    expect(ids.at(-1)).toBeNull()
  })
})
