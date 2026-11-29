/**
 * SSRF guard for user-supplied model endpoints (OpenAI-compatible / Ollama / LM Studio).
 * Hosted HELM: https only, public addresses only, no redirects, no credentials in the URL.
 * Self-hosted HELM (HELM_AI_ALLOW_LOCAL=true): loopback / private-network endpoints are allowed so a user's own
 * Ollama or LM Studio can be used. Every request re-validates (DNS is resolved right before the call).
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export interface EndpointCheck { ok: boolean; url?: string; reason?: string; addresses?: string[] }
type Resolver = (host: string) => Promise<string[]>
const defaultResolve: Resolver = async host => (await lookup(host, { all: true, verbatim: true })).map(a => a.address)

function v4Private(ip: string): boolean {
  const p = ip.split('.').map(Number)
  const [a, b] = [p[0]!, p[1]!]
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
}
function v6Private(ip: string): boolean {
  const x = ip.toLowerCase()
  if (x === '::' || x === '::1') return true
  const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return v4Private(mapped[1]!)
  return /^(fc|fd)/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff') || x.startsWith('64:ff9b:') || x.startsWith('2001:db8')
}
export const isPrivateAddress = (ip: string) => (isIP(ip) === 4 ? v4Private(ip) : isIP(ip) === 6 ? v6Private(ip) : true)

export async function checkEndpoint(raw: string, opts: { allowLocal?: boolean; resolve?: Resolver } = {}): Promise<EndpointCheck> {
  let u: URL
  try { u = new URL(raw.trim()) } catch { return { ok: false, reason: 'Not a valid URL' } }
  if (u.username || u.password) return { ok: false, reason: 'Credentials in the URL are not allowed — use the API key field' }
  if (u.protocol !== 'https:' && !(opts.allowLocal && u.protocol === 'http:')) return { ok: false, reason: opts.allowLocal ? 'Use http(s)' : 'Hosted HELM only accepts https endpoints' }
  if (u.hash) u.hash = ''
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const lower = host.toLowerCase()
  if (!opts.allowLocal && (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal') || lower === 'metadata.google.internal')) return { ok: false, reason: 'Local or internal hostnames are only allowed on self-hosted HELM' }
  let addrs: string[]
  try { addrs = isIP(host) ? [host] : await (opts.resolve ?? defaultResolve)(host) } catch { return { ok: false, reason: 'The hostname does not resolve' } }
  if (!addrs.length) return { ok: false, reason: 'The hostname does not resolve' }
  // Cloud metadata endpoints are never allowed, even self-hosted.
  if (addrs.some(a => a === '169.254.169.254' || a.toLowerCase() === 'fd00:ec2::254')) return { ok: false, reason: 'Cloud metadata addresses are blocked' }
  if (!opts.allowLocal && addrs.some(isPrivateAddress)) return { ok: false, reason: 'The endpoint resolves to a private or loopback address; only public endpoints are allowed on hosted HELM' }
  return { ok: true, url: u.toString().replace(/\/$/, ''), addresses: addrs }
}
