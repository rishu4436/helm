/**
 * SSRF guard for user-supplied model endpoints (OpenAI-compatible / Ollama / LM Studio).
 * Hosted HELM: https only, public addresses only, no redirects, no credentials in the URL.
 * Self-hosted HELM (HELM_AI_ALLOW_LOCAL=true): loopback / private-network endpoints are allowed so a user's own
 * Ollama or LM Studio can be used. Cloud-metadata / link-local addresses are blocked in every mode.
 *
 * DNS rebinding: `checkEndpoint` is a save-time/UX check only. The actual connection is made by `pinnedFetch`, whose
 * socket `lookup` hook resolves the host ONCE, validates EVERY resolved address, and hands exactly those validated
 * addresses to the TCP connect. There is no second, unchecked resolution between the check and the connection.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'

export interface EndpointCheck { ok: boolean; url?: string; reason?: string; addresses?: string[] }
export type Resolver = (host: string) => Promise<string[]>
const defaultResolve: Resolver = async host => (await dnsLookup(host, { all: true, verbatim: true })).map(a => a.address)

function v4Parts(ip: string) { return ip.split('.').map(Number) as [number, number, number, number] }
function v4Private(ip: string): boolean {
  const [a, b, c] = v4Parts(ip)
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224
}
/** Expand any IPv6 text form (incl. embedded IPv4) to 8 16-bit groups. */
export function expandV6(ip: string): number[] | null {
  let x = ip.toLowerCase().split('%')[0]!
  const m = x.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (m) { const [a, b, c, d] = v4Parts(m[2]!); x = `${m[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}` }
  const halves = x.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  const g = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail].map(h => parseInt(h || '0', 16))
  return g.length === 8 && g.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? g : null
}
const v4From = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
function v6Private(ip: string): boolean {
  const g = expandV6(ip)
  if (!g) return true
  if (g.every(n => n === 0)) return true // ::
  if (g.slice(0, 7).every(n => n === 0) && g[7] === 1) return true // ::1
  if (g.slice(0, 5).every(n => n === 0) && (g[5] === 0xffff || g[5] === 0)) return v4Private(v4From(g[6]!, g[7]!)) // v4-mapped / v4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b) return true // NAT64 (can reach internal v4)
  if (g[0] === 0x2002) return v4Private(v4From(g[1]!, g[2]!)) || true // 6to4: embeds a v4 relay; never a model endpoint
  if (g[0] === 0x2001 && g[1] === 0) return true // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true // documentation
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true // discard
  const top = g[0]!
  return (top & 0xfe00) === 0xfc00 /* fc00::/7 ULA */ || (top & 0xffc0) === 0xfe80 /* link-local */ || (top & 0xffc0) === 0xfec0 /* site-local */ || (top & 0xff00) === 0xff00 /* multicast */
}
export const isPrivateAddress = (ip: string) => (isIP(ip) === 4 ? v4Private(ip) : isIP(ip) === 6 ? v6Private(ip) : true)
/** Cloud metadata / link-local: blocked even on self-hosted HELM. */
export function isMetadataAddress(ip: string): boolean {
  if (isIP(ip) === 4) { const [a, b, c, d] = v4Parts(ip); return (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) }
  const g = expandV6(ip)
  if (!g) return true
  if (g.slice(0, 5).every(n => n === 0) && (g[5] === 0xffff || g[5] === 0)) return isMetadataAddress(v4From(g[6]!, g[7]!))
  return (g[0]! & 0xffc0) === 0xfe80 || (g[0] === 0xfd00 && g[1] === 0xec2)
}
/** Address policy shared by the save-time check and the connect-time lookup. Returns a reason when blocked. */
export function addressBlocked(ip: string, allowLocal: boolean): string | null {
  if (isMetadataAddress(ip)) return 'Cloud metadata / link-local addresses are blocked'
  if (!allowLocal && isPrivateAddress(ip)) return 'The endpoint resolves to a private or loopback address; only public endpoints are allowed on hosted HELM'
  return null
}
const INTERNAL_NAME = (h: string) => h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h === 'metadata.google.internal' || h === 'metadata'

export async function checkEndpoint(raw: string, opts: { allowLocal?: boolean; resolve?: Resolver } = {}): Promise<EndpointCheck> {
  let u: URL
  try { u = new URL(raw.trim()) } catch { return { ok: false, reason: 'Not a valid URL' } }
  if (u.username || u.password) return { ok: false, reason: 'Credentials in the URL are not allowed — use the API key field' }
  if (u.protocol !== 'https:' && !(opts.allowLocal && u.protocol === 'http:')) return { ok: false, reason: opts.allowLocal ? 'Use http(s)' : 'Hosted HELM only accepts https endpoints' }
  if (u.hash) u.hash = ''
  if (u.search) return { ok: false, reason: 'Query strings are not allowed in the base URL' }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const lower = host.toLowerCase()
  if (lower === 'metadata.google.internal' || lower === 'metadata') return { ok: false, reason: 'Cloud metadata addresses are blocked' }
  if (!opts.allowLocal && INTERNAL_NAME(lower)) return { ok: false, reason: 'Local or internal hostnames are only allowed on self-hosted HELM' }
  let addrs: string[]
  try { addrs = isIP(host) ? [host] : await (opts.resolve ?? defaultResolve)(host) } catch { return { ok: false, reason: 'The hostname does not resolve' } }
  if (!addrs.length) return { ok: false, reason: 'The hostname does not resolve' }
  for (const a of addrs) { const why = addressBlocked(a, !!opts.allowLocal); if (why) return { ok: false, reason: why } }
  return { ok: true, url: u.toString().replace(/\/$/, ''), addresses: addrs }
}

export class EgressBlocked extends Error { constructor(msg: string) { super(msg); this.name = 'EgressBlocked' } }

/**
 * Connect-time DNS hook: resolves once, rejects if ANY address is blocked, and returns exactly the validated addresses
 * to the socket. Used as the `lookup` option of the real HTTP(S) connection (closes the DNS-rebinding gap).
 */
export function guardedLookup(opts: { allowLocal?: boolean; resolve?: Resolver; onResolve?: (host: string, addrs: string[]) => void } = {}): LookupFunction {
  return ((hostname: string, options: { all?: boolean } | number | undefined, cb: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void) => {
    const all = typeof options === 'object' && !!options?.all
    ;(async () => {
      const h = hostname.replace(/^\[|\]$/g, '')
      if (INTERNAL_NAME(h.toLowerCase()) && !opts.allowLocal) throw new EgressBlocked('Local or internal hostnames are blocked')
      const addrs = isIP(h) ? [h] : await (opts.resolve ?? defaultResolve)(h)
      if (!addrs.length) throw new EgressBlocked('The hostname does not resolve')
      for (const a of addrs) { const why = addressBlocked(a, !!opts.allowLocal); if (why) throw new EgressBlocked(`${why} (${h})`) }
      opts.onResolve?.(h, addrs)
      return addrs
    })().then(addrs => (all ? cb(null, addrs.map(a => ({ address: a, family: isIP(a) }))) : cb(null, addrs[0]!, isIP(addrs[0]!))), e => cb(e as NodeJS.ErrnoException, all ? [] : '', 0))
  }) as unknown as LookupFunction
}

export interface PinnedFetchOptions { allowLocal?: boolean; resolve?: Resolver; maxBytes?: number; timeoutMs?: number }
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const MAX_TIMEOUT_MS = 90_000

/**
 * fetch()-compatible client for user-configured AI endpoints:
 *  - every connection goes through `guardedLookup` (validated, pinned addresses; IP literals validated too);
 *  - redirects are refused (a 3xx is an error, never followed);
 *  - the response body is capped (`maxBytes`, default 2 MiB) and the whole exchange has a hard timeout.
 */
export function pinnedFetch(o: PinnedFetchOptions = {}): typeof fetch {
  const maxBytes = o.maxBytes ?? MAX_RESPONSE_BYTES
  const lookup = guardedLookup({ allowLocal: o.allowLocal, resolve: o.resolve })
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
    if (u.protocol !== 'https:' && !(o.allowLocal && u.protocol === 'http:')) throw new EgressBlocked('Only https endpoints are allowed')
    if (u.username || u.password) throw new EgressBlocked('Credentials in the URL are not allowed')
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host)) { const why = addressBlocked(host, !!o.allowLocal); if (why) throw new EgressBlocked(why) }
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    const body = init.body === undefined || init.body === null ? undefined : typeof init.body === 'string' ? init.body : Buffer.from(init.body as ArrayBuffer)
    const timeoutMs = Math.min(o.timeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS)
    return await new Promise<Response>((resolve, reject) => {
      const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: init.method ?? 'GET', headers, lookup, timeout: timeoutMs, servername: isIP(host) ? undefined : host }, (res: IncomingMessage) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) { res.destroy(); reject(new EgressBlocked('Redirects are not allowed for AI endpoints')); return }
        const chunks: Buffer[] = []; let size = 0
        res.on('data', (c: Buffer) => { size += c.length; if (size > maxBytes) { res.destroy(); req.destroy(); reject(Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { name: 'ResponseTooLarge' })); return } chunks.push(c) })
        res.on('end', () => {
          const h = new Headers()
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : String(v))
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: h }))
        })
        res.on('error', reject)
      })
      const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs)
      req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })))
      req.on('error', e => { clearTimeout(timer); reject(e) })
      req.on('close', () => clearTimeout(timer))
      const sig = init.signal
      if (sig) { if (sig.aborted) req.destroy(Object.assign(new Error('aborted'), { name: (sig.reason as Error)?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError' })); else sig.addEventListener('abort', () => req.destroy(Object.assign(new Error('aborted'), { name: (sig.reason as Error)?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError' })), { once: true }) }
      if (body !== undefined) req.write(body)
      req.end()
    })
  }) as typeof fetch
}

/** Reads a fetch Response body with a hard size cap (for any fetch implementation, including injected ones). */
export async function readCapped(r: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const len = Number(r.headers?.get?.('content-length') ?? NaN)
  if (Number.isFinite(len) && len > maxBytes) throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { name: 'ResponseTooLarge' })
  if (!r.body || typeof (r.body as ReadableStream).getReader !== 'function') { const t = await r.text(); if (Buffer.byteLength(t) > maxBytes) throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { name: 'ResponseTooLarge' }); return t }
  const reader = (r.body as ReadableStream<Uint8Array>).getReader()
  const parts: Uint8Array[] = []; let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { name: 'ResponseTooLarge' }) }
    parts.push(value)
  }
  return Buffer.concat(parts.map(p => Buffer.from(p))).toString('utf8')
}
