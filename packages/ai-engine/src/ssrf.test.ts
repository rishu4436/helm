import { createServer as netServer } from 'node:net'
import { createServer as httpServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { addressBlocked, checkEndpoint, guardedLookup, isMetadataAddress, isPrivateAddress, pinnedFetch, readCapped } from './ssrf'
import { chat, AiError } from './providers'

const servers: Array<{ close: (cb?: () => void) => unknown }> = []
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r())))) })
const listen = async <T extends Server | ReturnType<typeof netServer>>(s: T) => { servers.push(s); await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r())); return (s.address() as AddressInfo).port }

describe('P0-3 address policy (IPv4 + IPv6 + metadata)', () => {
  it('blocks private, loopback, link-local, NAT64, 6to4, Teredo, mapped and compatible forms', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '198.18.0.1', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'fec0::1', 'ff02::1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '2001:0:4136::1', '2001:db8::1', '0:0:0:0:0:ffff:a00:1'])
      expect(isPrivateAddress(ip), ip).toBe(true)
    for (const ip of ['1.1.1.1', '8.8.8.8', '104.18.0.1', '2606:4700:4700::1111', '2a00:1450:4001::200e']) expect(isPrivateAddress(ip), ip).toBe(false)
  })
  it('metadata / link-local is blocked even on self-hosted (allowLocal)', () => {
    for (const ip of ['169.254.169.254', '::ffff:169.254.169.254', 'fd00:ec2::254', '100.100.100.200', 'fe80::a9fe:a9fe']) { expect(isMetadataAddress(ip), ip).toBe(true); expect(addressBlocked(ip, true), ip).toBeTruthy() }
    expect(addressBlocked('127.0.0.1', true)).toBeNull()
  })
})

describe('P0-3 DNS rebinding: the connection uses the validated, pinned addresses', () => {
  it('a host that resolves public at check time but private at connect time never gets a connection', async () => {
    let connections = 0
    const port = await listen(netServer(sock => { connections++; sock.destroy() }))
    let calls = 0
    const rebinding = async () => (++calls === 1 ? ['93.184.216.34'] : ['127.0.0.1'])
    const chk = await checkEndpoint(`https://rebind.test:${port}/v1`, { resolve: rebinding })
    expect(chk.ok).toBe(true) // the save-time check saw a public address
    const f = pinnedFetch({ resolve: rebinding })
    const err = await f(`https://rebind.test:${port}/v1/chat/completions`, { method: 'POST', body: '{}' }).catch(e => e)
    expect(err.name).toBe('EgressBlocked')
    expect(connections).toBe(0)
    expect(calls).toBe(2)
  })
  it('any blocked address in a multi-address answer rejects the whole lookup; IP literals are validated too', async () => {
    const lk = guardedLookup({ resolve: async () => ['1.1.1.1', '10.0.0.1'] })
    const e = await new Promise<Error | null>(r => (lk as unknown as (h: string, o: object, cb: (e: Error | null) => void) => void)('mixed.test', { all: true }, err => r(err)))
    expect(e?.name).toBe('EgressBlocked')
    expect((await pinnedFetch()('https://127.0.0.1/v1').catch(x => x)).name).toBe('EgressBlocked')
    expect((await pinnedFetch()('https://[::ffff:169.254.169.254]/latest').catch(x => x)).name).toBe('EgressBlocked')
    expect((await pinnedFetch()('http://example.com/v1').catch(x => x)).name).toBe('EgressBlocked') // https only (hosted)
  })
})

describe('P0-3 redirects, response size and timeouts (self-hosted local server)', () => {
  it('refuses redirects instead of following them', async () => {
    let hits = 0
    const port = await listen(httpServer((req, res) => { hits++; res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }); res.end() }))
    const err = await pinnedFetch({ allowLocal: true })(`http://127.0.0.1:${port}/v1/models`).catch(e => e)
    expect(err.name).toBe('EgressBlocked'); expect(String(err.message)).toMatch(/Redirect/)
    expect(hits).toBe(1)
  })
  it('caps the response size (socket level and for injected fetch implementations)', async () => {
    const port = await listen(httpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('x'.repeat(300_000)) }))
    const err = await pinnedFetch({ allowLocal: true, maxBytes: 100_000 })(`http://127.0.0.1:${port}/`).catch(e => e)
    expect(err.name).toBe('ResponseTooLarge')
    const big = new Response('y'.repeat(3 * 1024 * 1024))
    expect((await readCapped(big).catch(e => e)).name).toBe('ResponseTooLarge')
    const fake = (async () => new Response('{"choices":[' + ' '.repeat(3 * 1024 * 1024) + ']}')) as unknown as typeof fetch
    const e2 = await chat({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test-0000000000000', fetch: fake }, { model: 'm', messages: [] }).catch(e => e)
    expect(e2).toBeInstanceOf(AiError); expect(e2.code).toBe('BAD_RESPONSE')
  })
  it('enforces a hard timeout', async () => {
    const port = await listen(httpServer(() => { /* never answers */ }))
    const t0 = Date.now()
    const err = await pinnedFetch({ allowLocal: true, timeoutMs: 300 })(`http://127.0.0.1:${port}/`).catch(e => e)
    expect(err.name).toBe('TimeoutError'); expect(Date.now() - t0).toBeLessThan(3000)
  })
  it('works end-to-end for an allowed endpoint (self-hosted)', async () => {
    const port = await listen(httpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })) }))
    const r = await chat({ provider: 'compatible', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: null, fetch: pinnedFetch({ allowLocal: true }) }, { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
    expect(r.text).toBe('OK')
  })
})
