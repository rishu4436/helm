import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import {
  AgentPolicySchema, SeriesCache, TF_MS, decideTrigger, evaluateAt, initialTriggerState, isSeriesOperand, requiredBars, usesKinds,
  type AgentPolicy, type EvalResult, type Node, type TriggerState,
} from '@helm/agent-engine'
import { toJsonSafe } from '@helm/portfolio'
import { dec, type ProviderId } from '@helm/shared'
import { FEE_ASSUMPTION } from '../engine/market'
import { loadAccount } from '../engine/accounts'
import { refreshOrder } from '../engine/trade'
import { emitPulse } from '../engine/pulse'
import { evaluatePriceAlerts } from '../engine/market-alerts'
import type { CoinGecko } from '../engine/coingecko'
import { createResearch } from '../engine/coingecko-quota'
import { accountMetrics, type AccountMetrics } from './account-metrics'
import { MarketDataService, isMdProvider, type MarketRef } from './market-data'
import { deliverPending, notify, pollTelegramLinks } from './notify'
import { agentView, decision, freshPreview, killSwitch, type AgentCtx, type AgentStateJson, type SimLedger, type StoredTicket } from './service'

export const WORKER_VERSION = 'agents-1.0.0'
export interface WorkerOptions { workerId?: string; mode?: 'inline' | 'standalone' | 'test'; tickMs?: number; batch?: number; perUser?: number; leaseMs?: number; concurrency?: number; md?: MarketDataService; research?: CoinGecko; now?: () => number; log?: (msg: string, o?: Record<string, unknown>) => void; beforeCommit?: (agentId: string, what: 'trigger' | 'proposal' | 'sim') => Promise<void> | void }

type AgentRow = Awaited<ReturnType<PrismaClient['agent']['findUniqueOrThrow']>>
/** The agent was paused / edited / disabled, or this worker lost its lease, while it was being evaluated. Nothing is committed. */
export class EvaluationSuperseded extends Error { constructor(readonly why: string) { super(`Evaluation discarded: ${why}`) } }
const ACCOUNT_KINDS = ['portfolio', 'position']
const SCALAR_KINDS = ['portfolio', 'position', 'funding_rate', 'time']
const usesScalars = (n: Node) => usesKinds(n, SCALAR_KINDS)
const usesMarket = (n: Node) => {
  const walk = (x: Node): boolean => x.type === 'rule' ? (isSeriesOperand(x.left) && x.left.kind !== 'const') || (isSeriesOperand(x.right) && x.right.kind !== 'const') : x.children.some(walk)
  return walk(n)
}

/**
 * HELM Agent worker: one multi-user process that evaluates every user's ACTIVE agents.
 * Scheduling is PostgreSQL-backed (no Redis): due agents are claimed with FOR UPDATE SKIP LOCKED and a lease, so two
 * workers never evaluate the same agent at once; an expired lease (crashed worker) is reclaimed on the next tick.
 * Fair scheduling: at most `perUser` agents per user per claim batch. The worker never calls an LLM and never
 * submits an exchange order (except the isolated SIMULATED ledger in simulation mode, which is not an exchange).
 */
export class AgentWorker {
  readonly id: string
  readonly md: MarketDataService
  private timer: NodeJS.Timeout | null = null
  private running = false
  private stopping = false
  private startedAt = new Date()
  private lastHousekeeping = 0
  private lastTelegram = 0
  private lastPriceAlertCheck = 0
  private readonly research: CoinGecko
  readonly stats = { ticks: 0, claimed: 0, evaluations: 0, triggers: 0, proposals: 0, priceAlerts: 0, priceAlertErrors: 0, errors: 0, lastTickMs: 0, maxTickMs: 0, killSwitch: false }
  private readonly o: Required<Omit<WorkerOptions, 'md' | 'workerId' | 'beforeCommit' | 'research'>>
  private readonly beforeCommit: WorkerOptions['beforeCommit']

  constructor(private readonly ctx: AgentCtx, opts: WorkerOptions = {}) {
    this.id = opts.workerId ?? `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`
    this.md = opts.md ?? new MarketDataService(undefined, ctx.prisma)
    this.research = opts.research ?? createResearch(ctx.prisma)
    this.beforeCommit = opts.beforeCommit
    this.o = { mode: opts.mode ?? 'standalone', tickMs: opts.tickMs ?? 5000, batch: opts.batch ?? 25, perUser: opts.perUser ?? 3, leaseMs: opts.leaseMs ?? 90_000, concurrency: opts.concurrency ?? 4, now: opts.now ?? Date.now, log: opts.log ?? ((m, x) => console.log(JSON.stringify({ t: new Date().toISOString(), worker: this.id, msg: m, ...x }))) }
  }

  get prisma() { return this.ctx.prisma }
  private now() { return new Date(this.o.now()) }

  async start() {
    await this.heartbeat()
    this.o.log('agent worker started', { mode: this.o.mode, version: WORKER_VERSION })
    const loop = async () => {
      if (this.stopping) return
      try { await this.tick() } catch (e) { this.stats.errors++; this.o.log('tick failed', { error: (e as Error).message }) }
      if (!this.stopping) this.timer = setTimeout(loop, this.o.tickMs)
    }
    this.timer = setTimeout(loop, 250)
  }

  /** Graceful shutdown: stop claiming, wait for the in-flight batch, release leases, mark heartbeat stopped. */
  async stop() {
    this.stopping = true
    if (this.timer) clearTimeout(this.timer)
    for (let i = 0; i < 100 && this.running; i++) await new Promise(r => setTimeout(r, 100))
    await this.prisma.agent.updateMany({ where: { leaseOwner: this.id }, data: { leaseOwner: null, leaseUntil: null } }).catch(() => null)
    await this.prisma.workerHeartbeat.update({ where: { workerId: this.id }, data: { stoppedAt: new Date(), lastBeatAt: new Date(), stats: toJsonSafe(this.stats) as Prisma.InputJsonValue } }).catch(() => null)
    this.o.log('agent worker stopped')
  }

  async heartbeat() {
    const data = { host: hostname(), mode: this.o.mode, version: WORKER_VERSION, lastBeatAt: this.now(), stoppedAt: null, stats: toJsonSafe({ ...this.stats, md: this.md.stats, memMb: Math.round(process.memoryUsage().rss / 1e6) }) as Prisma.InputJsonValue }
    await this.prisma.workerHeartbeat.upsert({ where: { workerId: this.id }, create: { workerId: this.id, startedAt: this.startedAt, ...data }, update: data })
  }

  /** One scheduling cycle. Safe to call concurrently from several processes. */
  async tick(): Promise<{ claimed: number; skipped?: string }> {
    if (this.running) return { claimed: 0, skipped: 'busy' }
    this.running = true
    const t0 = Date.now()
    try {
      this.stats.ticks++
      const kill = await killSwitch(this.prisma)
      this.stats.killSwitch = kill.on
      await this.heartbeat()
      if (kill.on) return { claimed: 0, skipped: 'kill switch on' }
      await this.expireProposals()
      const ids = await this.claim()
      this.stats.claimed += ids.length
      for (let i = 0; i < ids.length; i += this.o.concurrency) await Promise.all(ids.slice(i, i + this.o.concurrency).map(id => this.runAgent(id)))
      if (this.research.enabled && this.o.now() - this.lastPriceAlertCheck >= 15_000) {
        this.lastPriceAlertCheck = this.o.now()
        try { this.stats.priceAlerts += await evaluatePriceAlerts(this.prisma, this.research, this.now()) }
        catch { this.stats.priceAlertErrors++ }
      }
      if (Date.now() - this.lastTelegram > 30_000) { this.lastTelegram = Date.now(); await pollTelegramLinks(this.prisma).catch(() => 0) }
      await deliverPending(this.prisma).catch(() => null)
      if (Date.now() - this.lastHousekeeping > 60_000) { this.lastHousekeeping = Date.now(); await this.housekeeping().catch(e => this.o.log('housekeeping failed', { error: (e as Error).message })) }
      return { claimed: ids.length }
    } finally {
      this.running = false
      this.stats.lastTickMs = Date.now() - t0
      this.stats.maxTickMs = Math.max(this.stats.maxTickMs, this.stats.lastTickMs)
    }
  }

  /** Atomic lease claim with per-user fairness. */
  async claim(): Promise<string[]> {
    // Prisma stores DateTime as naive UTC timestamps; pass ISO strings and convert explicitly so the comparison
    // is independent of the database session time zone.
    // Prisma stores DateTime as naive UTC; pass ISO strings and convert explicitly so comparisons do not depend on
    // the database session time zone (a Date parameter is a timestamptz and would be compared in local time).
    const now = this.now().toISOString()
    const until = new Date(this.o.now() + this.o.leaseMs).toISOString()
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE "Agent" SET "leaseOwner" = ${this.id}, "leaseUntil" = (${until}::timestamptz AT TIME ZONE 'UTC'), "runState" = 'EVALUATING'
      WHERE id IN (
        SELECT id FROM (
          SELECT id, row_number() OVER (PARTITION BY "userId" ORDER BY "nextRunAt") AS rn, "nextRunAt"
          FROM "Agent"
          WHERE status = 'ACTIVE' AND "nextRunAt" <= (${now}::timestamptz AT TIME ZONE 'UTC') AND ("leaseUntil" IS NULL OR "leaseUntil" < (${now}::timestamptz AT TIME ZONE 'UTC'))
        ) ranked WHERE rn <= ${this.o.perUser}
        ORDER BY "nextRunAt" LIMIT ${this.o.batch}
      )
      AND status = 'ACTIVE' AND ("leaseUntil" IS NULL OR "leaseUntil" < (${now}::timestamptz AT TIME ZONE 'UTC') OR "leaseOwner" = ${this.id})
      RETURNING id`
    // Note: the outer WHERE re-checks the lease, so if two workers race on the same row only one UPDATE matches.
    return rows.map(r => r.id)
  }

  /**
   * Commit point for anything consequential (trigger, proposal, simulated fill). Inside ONE transaction the agent row is
   * locked (SELECT … FOR UPDATE) and re-checked: still ACTIVE, still leased by THIS worker (lease not expired), and the
   * policy version is the one that was evaluated. Pause/edit/disable update the same row, so they serialize with this
   * check: a pause or edit that lands before the commit point always wins and nothing is written.
   */
  async guarded<T>(a: AgentRow, what: 'trigger' | 'proposal' | 'sim', fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if (this.beforeCommit) await this.beforeCommit(a.id, what)
    return this.prisma.$transaction(async tx => {
      const [row] = await tx.$queryRaw<Array<{ status: string; currentVersion: number; leaseOwner: string | null; leaseUntil: Date | null }>>`SELECT status, "currentVersion", "leaseOwner", "leaseUntil" FROM "Agent" WHERE id = ${a.id} FOR UPDATE`
      const why = !row ? 'agent deleted' : row.status !== 'ACTIVE' ? `agent is ${row.status}` : row.leaseOwner !== this.id ? 'lease taken over by another worker'
        : row.currentVersion !== a.currentVersion ? `policy changed (evaluated v${a.currentVersion}, current v${row.currentVersion})`
        : row.leaseUntil && row.leaseUntil.getTime() <= this.o.now() ? 'lease expired' : null
      if (why) throw new EvaluationSuperseded(why)
      return fn(tx)
    })
  }

  private async release(a: AgentRow, data: Prisma.AgentUpdateInput) {
    await this.prisma.agent.updateMany({ where: { id: a.id, leaseOwner: this.id }, data: { leaseOwner: null, leaseUntil: null, ...(data as Prisma.AgentUpdateManyMutationInput) } })
  }

  async runAgent(id: string) {
    const a = await this.prisma.agent.findFirst({ where: { id, leaseOwner: this.id } })
    if (!a) return
    const t0 = Date.now()
    try {
      if (a.status !== 'ACTIVE') return this.release(a, {})
      const policy = AgentPolicySchema.parse(a.policy)
      const now = this.now()
      if (policy.monitoring.expiresAt && Date.parse(policy.monitoring.expiresAt) <= now.getTime()) {
        await this.release(a, { status: 'EXPIRED', runState: 'IDLE' })
        await decision(this.prisma, a, 'EXPIRED', 'Agent expired as scheduled. Existing exchange orders were not changed.')
        await notify(this.prisma, { userId: a.userId, agentId: a.id, severity: 'notice', title: `HELM Agent: ${a.name}`, body: 'Agent expired as scheduled.', dedupeKey: `expired:${a.id}`, channels: policy.notifications.channels })
        return
      }
      if (policy.monitoring.startAt && Date.parse(policy.monitoring.startAt) > now.getTime()) return this.release(a, { nextRunAt: new Date(policy.monitoring.startAt), runState: 'WAITING' })
      const next = await this.evaluate(a, policy)
      this.stats.evaluations++
      await this.release(a, { ...next, nextRunAt: new Date(now.getTime() + policy.monitoring.intervalSec * 1000), attempts: 0, lastError: null, lastEvaluatedAt: now })
    } catch (e) {
      if (e instanceof EvaluationSuperseded) {
        // Not a failure: the user paused/edited (or the lease moved). Nothing from this evaluation was committed.
        await decision(this.prisma, a, 'EVALUATION_DISCARDED', `${e.message}. No trigger, proposal or simulated fill was recorded.`, { reason: e.why })
        await this.release(a, {})
        return
      }
      this.stats.errors++
      const msg = ((e as { helm?: { message?: string } }).helm?.message ?? (e as Error).message ?? 'error').slice(0, 300)
      const attempts = a.attempts + 1
      const fatal = attempts >= 5
      await this.release(a, { attempts, lastError: msg, nextRunAt: new Date(Date.now() + Math.min(600_000, 5000 * 2 ** attempts)), ...(fatal ? { status: 'ERROR', runState: 'IDLE' } : { runState: 'WAITING' }) })
      await decision(this.prisma, a, fatal ? 'ERROR' : 'EVALUATION_FAILED', fatal ? `Stopped after ${attempts} consecutive failures: ${msg}` : `Evaluation failed (attempt ${attempts}, retrying with backoff): ${msg}`, {}, fatal ? 'warning' : 'info')
      if (fatal) await notify(this.prisma, { userId: a.userId, agentId: a.id, severity: 'warning', title: `HELM Agent: ${a.name}`, body: `Agent stopped after repeated errors: ${msg}. Existing orders were not changed.`, dedupeKey: `error:${a.id}:${a.updatedAt.getTime()}`, channels: ['in_app', 'g2'] })
      this.o.log('agent evaluation failed', { agent: a.id, attempts, error: msg })
    } finally {
      if (Date.now() - t0 > 10_000) this.o.log('slow agent evaluation', { agent: a.id, ms: Date.now() - t0 })
    }
  }

  /** Deterministic evaluation of one agent. Returns fields to persist on the Agent row. */
  async evaluate(a: AgentRow, policy: AgentPolicy): Promise<Prisma.AgentUpdateInput> {
    const { prisma } = this
    const now = this.now()
    const st = { ...((a.state ?? {}) as AgentStateJson) }
    let trig: TriggerState = st.trigger ?? initialTriggerState(policy.monitoring)
    const root = policy.strategy.root
    const tf = policy.strategy.timeframe
    const needMarket = usesMarket(root) || (policy.mode === 'simulation' && !!policy.instrument)
    const scalarMode = usesScalars(root)
    const acct = await prisma.tradingAccount.findFirst({ where: { id: policy.accountId, userId: a.userId } })
    if (!acct) throw new Error('Account no longer exists or is not owned by this user')

    // ---- market data (shared cache) ----
    let cache = new SeriesCache([])
    let source: string | null = null, dataAgeMs: number | null = null
    let ref: MarketRef | null = null
    if (needMarket && policy.instrument) {
      if (!isMdProvider(acct.provider)) throw new Error(`No public market data for ${acct.provider}`)
      ref = { provider: acct.provider, product: policy.instrument.product, asset: policy.instrument.asset }
      const set = await this.md.candles(ref, tf, Math.max(requiredBars(policy.strategy) + 2, 30))
      const closed = set.candles.filter(c => c.closed)
      source = set.source
      const last = closed[closed.length - 1]
      dataAgeMs = last ? now.getTime() - last.closeTime : null
      if (set.stale || !closed.length) {
        const changed = a.runState !== 'STALE_DATA'
        if (changed) {
          await decision(prisma, a, 'STALE_DATA', `Market data is stale or unavailable (${set.error ?? 'no recent completed candle'}); no decision made`, { source, dataAgeMs, error: set.error }, 'warning')
          await notify(prisma, { userId: a.userId, agentId: a.id, severity: 'warning', title: `HELM Agent: ${a.name}`, body: 'Market data is stale; monitoring is paused until fresh data arrives. No action taken.', dedupeKey: `stale:${a.id}:${Math.floor(now.getTime() / 3600_000)}`, channels: policy.notifications.channels })
        }
        await prisma.agentEvaluation.create({ data: { agentId: a.id, userId: a.userId, version: a.currentVersion, outcome: 'STALE_DATA', dataAgeMs: dataAgeMs === null ? null : Math.min(dataAgeMs, 2_000_000_000) } })
        return { runState: 'STALE_DATA', state: { ...st, lastOutcome: 'STALE_DATA' } as unknown as Prisma.InputJsonValue }
      }
      cache = new SeriesCache(closed)
    }

    // ---- monitoring gap detection (never claim continuous operation) ----
    const gapMs = Math.max(3 * policy.monitoring.intervalSec * 1000, needMarket ? 2 * TF_MS[tf] : 0) + 30_000
    if (a.lastSuccessAt && now.getTime() - a.lastSuccessAt.getTime() > gapMs) {
      await decision(prisma, a, 'MONITORING_GAP', `Monitoring gap: no successful evaluation from ${a.lastSuccessAt.toISOString()} to ${now.toISOString()} (worker offline or asleep). ${needMarket && !scalarMode ? 'Missed candles are checked retrospectively and labelled HISTORICAL.' : 'Account conditions cannot be reconstructed for this period.'}`, { from: a.lastSuccessAt, to: now, seconds: Math.round((now.getTime() - a.lastSuccessAt.getTime()) / 1000) }, 'notice')
    }

    // ---- account / funding scalars ----
    let metrics: AccountMetrics | null = null
    const scalarInputs: { fundingRatePct?: number | null; portfolio?: Record<string, number | null>; position?: Record<string, number | null> } = {}
    if (usesKinds(root, ACCOUNT_KINDS) || policy.category === 'guardian') {
      try {
        const la = await loadAccount(prisma, this.ctx.key, this.ctx.adapters, a.userId, policy.accountId)
        metrics = await accountMetrics(la, policy.instrument?.instrumentId ?? null, st.peakEquity ?? null)
        scalarInputs.portfolio = metrics.portfolio; scalarInputs.position = metrics.position
        if (metrics.portfolio.equity_usd !== null) st.peakEquity = Math.max(st.peakEquity ?? 0, metrics.portfolio.equity_usd ?? 0)
      } catch (e) { scalarInputs.portfolio = {}; scalarInputs.position = {}; source = `account read failed: ${(e as { code?: string }).code ?? 'ERROR'}` }
    }
    if (usesKinds(root, ['funding_rate']) && ref) scalarInputs.fundingRatePct = await this.md.fundingRatePct(ref)

    // ---- evaluate: every new completed bar since the last processed one (bounded), in order ----
    const n = cache.candles.length
    type Step = { idx: number; key: number; at: number; historical: boolean }
    const steps: Step[] = []
    if (scalarMode || !needMarket || !usesMarket(root)) {
      steps.push({ idx: n - 1, key: Math.floor(now.getTime() / (policy.monitoring.intervalSec * 1000)), at: now.getTime(), historical: false })
    } else {
      const last = trig.lastKey
      const firstNew = last === null ? n - 1 : cache.candles.findIndex(c => c.openTime > last)
      if (firstNew >= 0) for (let i = Math.max(firstNew, n - 500); i < n; i++) steps.push({ idx: i, key: cache.candles[i]!.openTime, at: i === n - 1 ? now.getTime() : cache.candles[i]!.closeTime, historical: i < n - 1 })
    }
    let lastResult: EvalResult | null = null, lastOutcome = trig.lastKey === null ? 'NO_NEW_DATA' : 'DUPLICATE'
    let runState: string = a.runState === 'EVALUATING' || a.runState === 'STALE_DATA' || a.runState === 'IDLE' ? 'WAITING' : a.runState
    let completed = false
    for (const s of steps) {
      const r = evaluateAt(root, cache, s.idx, scalarInputs, s.at, trig.prevScalars)
      const d = decideTrigger(policy.monitoring, trig, r, s.key, s.at)
      trig = d.next; lastResult = r; lastOutcome = d.outcome
      if (d.outcome === 'MAX_TRIGGERS') { completed = true; break }
      if (!d.fire) continue
      // Trigger row is unique on (agent, dedupeKey): a racing worker cannot create a second one.
      let triggerId: string
      try {
        const t = await this.guarded(a, 'trigger', tx => tx.agentTrigger.create({ data: { agentId: a.id, userId: a.userId, version: a.currentVersion, dedupeKey: d.dedupeKey, barTime: r.barTime ? new Date(r.barTime) : null, price: r.price !== null ? String(r.price) : null, historical: s.historical, trace: toJsonSafe({ rules: r.rules, source, scalars: r.scalars }) as Prisma.InputJsonValue } }))
        triggerId = t.id
      } catch (e) { if (e instanceof EvaluationSuperseded) throw e; lastOutcome = 'DUPLICATE'; continue }
      this.stats.triggers++
      if (s.historical) {
        await decision(prisma, a, 'HISTORICAL_TRIGGER', `HISTORICAL: condition was met on the candle at ${new Date(r.barTime!).toISOString()} while monitoring was not running. No proposal is created from stale data.`, { triggerId, rules: r.rules, price: r.price, source }, 'notice')
        await notify(prisma, { userId: a.userId, agentId: a.id, severity: 'notice', title: `HELM Agent: ${a.name}`, body: `Detected retrospectively (historical): condition met at ${new Date(r.barTime!).toISOString().slice(0, 16)}Z. No proposal was created. No order has been placed.`, dedupeKey: `hist:${triggerId}`, channels: policy.notifications.channels })
        continue
      }
      runState = await this.onTrigger(a, policy, triggerId, r, source, metrics)
    }
    if (trig.triggerCount >= policy.monitoring.maxTriggers && !completed) completed = runState !== 'AWAITING_APPROVAL' && trig.triggerCount >= policy.monitoring.maxTriggers
    // Simulation-mode exits run every evaluation on the isolated ledger.
    if (policy.mode === 'simulation' && cache.candles.length) await this.simExits(a, policy, st, cache, now)

    if (lastResult && steps.length) {
      await prisma.agentEvaluation.create({ data: { agentId: a.id, userId: a.userId, version: a.currentVersion, outcome: lastOutcome, satisfied: lastResult.satisfied, barTime: lastResult.barTime ? new Date(lastResult.barTime) : null, price: lastResult.price !== null ? String(lastResult.price) : null, dataAgeMs: dataAgeMs === null ? null : Math.min(dataAgeMs, 2_000_000_000), durationMs: null, rules: toJsonSafe(lastResult.rules.map(x => ({ label: x.label, satisfied: x.satisfied, left: x.left, right: x.right }))) as Prisma.InputJsonValue } })
      st.lastTrace = { at: now.toISOString(), satisfied: lastResult.satisfied, rules: lastResult.rules, source, dataAgeMs, price: lastResult.price, barTime: lastResult.barTime }
    }
    st.lastOutcome = lastOutcome
    st.trigger = trig
    if (a.runState === 'STALE_DATA') await decision(prisma, a, 'DATA_RECOVERED', 'Fresh market data received; monitoring resumed', { source })
    const out: Prisma.AgentUpdateInput = { state: toJsonSafe(st) as Prisma.InputJsonValue, runState, triggerCount: trig.triggerCount, lastSuccessAt: now }
    if (completed) {
      out.status = 'COMPLETED'; out.runState = 'IDLE'
      await decision(prisma, a, 'COMPLETED', `Reached the maximum of ${policy.monitoring.maxTriggers} triggers; monitoring stopped`)
    }
    return out
  }

  /** What happens on a live trigger depends ONLY on the user-approved execution mode. */
  private async onTrigger(a: AgentRow, policy: AgentPolicy, triggerId: string, r: EvalResult, source: string | null, metrics: AccountMetrics | null): Promise<string> {
    const { prisma } = this
    const why = r.rules.map(x => `${x.label}: ${x.satisfied ? 'yes' : 'no'}`).join('; ')
    const base = { triggerId, rules: r.rules, price: r.price, barTime: r.barTime, source }
    const title = `HELM Agent: ${a.name}`
    if (policy.mode === 'monitor' || (policy.mode === 'advisory' && !policy.action)) {
      await decision(prisma, a, 'TRIGGERED', `Condition satisfied (${why}). Monitor-only: notification sent, nothing prepared.`, base, 'notice')
      const n = await notify(prisma, { userId: a.userId, agentId: a.id, severity: policy.category === 'guardian' ? 'warning' : 'notice', title, body: `Condition satisfied. ${why}. No order has been placed.`, dedupeKey: `trig:${triggerId}`, channels: policy.notifications.channels })
      await decision(prisma, a, 'NOTIFIED', `Notification ${n.suppressed ? `suppressed (${n.suppressed}), kept in-app` : 'delivered in-app'}`, { triggerId, ...n })
      if (policy.category === 'guardian') await emitPulse(prisma, { userId: a.userId, kind: 'WATCHLIST_CONDITION', severity: 3, accountId: policy.accountId, instrumentId: policy.instrument?.instrumentId ?? null, reason: `${a.name}: ${why}`, context: { agentId: a.id }, dedupeKey: `agent:${triggerId}` }).catch(() => null)
      return 'TRIGGERED'
    }
    if (policy.mode === 'advisory') {
      const ideas = advisoryIdeas(policy, metrics)
      await decision(prisma, a, 'ADVISORY', `Condition satisfied (${why}). Possible actions (not prepared): ${ideas.join(' · ')}`, { ...base, ideas }, 'notice')
      await notify(prisma, { userId: a.userId, agentId: a.id, severity: 'notice', title, body: `Condition satisfied. Possible actions: ${ideas.join('; ')}. Nothing was prepared and no order has been placed.`, dedupeKey: `trig:${triggerId}`, channels: policy.notifications.channels })
      return 'TRIGGERED'
    }
    if (policy.mode === 'simulation') return this.simEntry(a, policy, triggerId, r)
    // ---- approval-required: prepare a proposal with the existing HELM engines ----
    const day = new Date().toISOString().slice(0, 10)
    const fresh = await prisma.agent.findUniqueOrThrow({ where: { id: a.id }, select: { proposalsDay: true, proposalsToday: true } })
    const today = fresh.proposalsDay === day ? fresh.proposalsToday : 0
    if (today >= policy.limits.maxDailyProposals) {
      await decision(prisma, a, 'PROPOSAL_LIMIT', `Condition satisfied but the daily proposal limit (${policy.limits.maxDailyProposals}) is reached; nothing prepared`, base, 'notice')
      await notify(prisma, { userId: a.userId, agentId: a.id, severity: 'notice', title, body: 'Condition satisfied, but the daily proposal limit is reached. Nothing prepared.', dedupeKey: `limit:${triggerId}`, channels: policy.notifications.channels })
      return 'WAITING'
    }
    await prisma.agent.update({ where: { id: a.id }, data: { proposalsDay: day, proposalsToday: today + 1 } })
    return this.prepareProposal(a, policy, triggerId, r, base, metrics)
  }

  private async prepareProposal(a: AgentRow, policy: AgentPolicy, triggerId: string, r: EvalResult, base: Record<string, unknown>, metrics: AccountMetrics | null): Promise<string> {
    const { prisma } = this
    const act = policy.action!
    const title = `HELM Agent: ${a.name}`
    const notes: string[] = []
    let ticket: StoredTicket
    if (act.kind === 'protect') {
      const target = metrics?.unprotected[0]
      if (!target) { await decision(prisma, a, 'NOTHING_TO_PREPARE', 'No unprotected position found at preparation time', base); return 'WAITING' }
      ticket = { kind: 'protect', accountId: policy.accountId, instrumentId: target.instrumentId, side: target.side === 'SHORT' ? 'BUY' : 'SELL', stopOffsetPercent: String(act.stopLossPct ?? 3) }
    } else {
      const instrumentId = policy.instrument!.instrumentId!
      ticket = { kind: act.kind, accountId: policy.accountId, instrumentId, side: act.side, leverage: policy.instrument!.product === 'perp' ? String(act.leverage) : null, stopOffsetPercent: act.kind === 'entry' && act.stopLossPct ? String(act.stopLossPct) : null }
      const cap = Number(policy.limits.maxOrderNotionalUsd)
      if (act.sizing.type === 'notional') ticket.notional = String(Math.min(Number(act.sizing.value), cap))
      else if (act.sizing.type === 'quantity') ticket.quantity = act.sizing.value
      else if (act.sizing.type === 'fraction_position') { ticket.fraction = String(act.sizing.value); ticket.reduceOnly = true }
      else {
        const eq = metrics?.portfolio.equity_usd ?? null
        if (eq === null) { await decision(prisma, a, 'PROPOSAL_FAILED', 'Percent-of-capital sizing needs account equity, which could not be read', base, 'warning'); return 'WAITING' }
        const v = Math.min((eq * act.sizing.value) / 100, cap)
        ticket.notional = v.toFixed(2); notes.push(`Size = ${act.sizing.value}% of account equity $${eq.toFixed(2)}, capped at $${cap}`)
      }
      if (act.kind === 'close') { ticket.fraction = '1'; ticket.reduceOnly = true; ticket.notional = null }
    }
    let pv: Awaited<ReturnType<typeof freshPreview>>
    try { pv = await freshPreview(this.ctx, a.userId, ticket) }
    catch (e) {
      const msg = (e as { helm?: { message?: string } }).helm?.message ?? (e as Error).message
      await decision(prisma, a, 'PROPOSAL_FAILED', `Could not prepare the proposal: ${msg}`, { ...base, ticket }, 'warning')
      await notify(prisma, { userId: a.userId, agentId: a.id, severity: 'warning', title, body: `Condition satisfied, but HELM could not prepare a proposal: ${msg}. No order has been placed.`, dedupeKey: `pfail:${triggerId}`, channels: policy.notifications.channels })
      return 'WAITING'
    }
    // Agent-level limits on top of HELM Shield.
    const agentFindings: Array<{ rule: string; verdict: string; message: string }> = []
    const est = pv.preview as { estimatedNotional?: string | null; estimatedPrice?: string | null; estimatedFee?: string | null }
    if (act.kind === 'entry' && est.estimatedNotional && metrics) {
      const exp = (metrics.portfolio.gross_exposure_usd ?? 0) + Number(est.estimatedNotional)
      if (exp > Number(policy.limits.maxTotalExposureUsd)) agentFindings.push({ rule: 'agent_max_total_exposure', verdict: 'BLOCK', message: `Account exposure would be $${exp.toFixed(2)}, above this agent's limit $${policy.limits.maxTotalExposureUsd}` })
    }
    const verdict = agentFindings.some(f => f.verdict === 'BLOCK') ? 'BLOCK' : (pv.risk as { verdict: string }).verdict
    const blocked = verdict === 'BLOCK'
    const expiresAt = new Date(Date.now() + policy.proposalTtlSec * 1000)
    const snapshot = { ticket, trigger: base, preview: pv.preview, risk: pv.risk, order: pv.order, account: pv.account, label: pv.label, agentFindings, verdict, notes, preparedAt: new Date().toISOString(), note: 'Snapshot at trigger time. Not executable: review generates a fresh preview.' }
    const p = await this.guarded(a, 'proposal', tx => tx.agentProposal.create({ data: {
      agentId: a.id, userId: a.userId, triggerId, version: a.currentVersion, status: blocked ? 'BLOCKED' : 'OPEN', kind: ticket.kind, mode: policy.mode, accountId: policy.accountId,
      instrumentId: ticket.instrumentId, side: ticket.side, notionalUsd: est.estimatedNotional ?? ticket.notional ?? null, quantity: ticket.quantity ?? null, leverage: ticket.leverage ?? null,
      stopLossPct: act.stopLossPct !== null ? String(act.stopLossPct) : null, takeProfitPct: act.takeProfitPct !== null ? String(act.takeProfitPct) : null,
      triggerPrice: r.price !== null ? String(r.price) : null, marketDataAt: r.barTime ? new Date(r.barTime) : null, snapshot: toJsonSafe(snapshot) as Prisma.InputJsonValue, expiresAt,
    } }))
    // The trigger-time preview is a snapshot only: its token never left the server; retire it so it can never be confirmed.
    await prisma.orderProposal.updateMany({ where: { id: pv.proposalId, status: { in: ['OPEN', 'BLOCKED'] } }, data: { status: 'SNAPSHOT' } })
    this.stats.proposals++
    const acctLabel = (pv.account as { alias?: string; environmentLabel?: string }).alias ?? 'account'
    const size = est.estimatedNotional ? `$${Number(est.estimatedNotional).toFixed(2)}` : ticket.quantity ?? ticket.fraction ?? ''
    if (blocked) {
      await decision(prisma, a, 'BLOCKED_BY_RISK', `Proposal ${p.id} prepared but BLOCKED by risk checks: ${[...agentFindings, ...((pv.risk as { findings?: Array<{ verdict: string; message: string }> }).findings ?? [])].filter(f => f.verdict === 'BLOCK').map(f => f.message).join('; ')}`, { ...base, proposalId: p.id, verdict }, 'warning')
      await notify(prisma, { userId: a.userId, agentId: a.id, proposalId: p.id, severity: 'warning', title, body: `Condition satisfied, but the prepared ${ticket.side} ${size} on ${acctLabel} is blocked by your risk limits. No order has been placed.`, dedupeKey: `prop:${p.id}`, channels: policy.notifications.channels })
      return 'BLOCKED_BY_RISK'
    }
    await decision(prisma, a, 'PROPOSAL_CREATED', `Condition satisfied; ${ticket.kind} proposal ${p.id} prepared (${ticket.side} ${size}, Shield ${verdict}). Awaiting your review.`, { ...base, proposalId: p.id, verdict, estimate: est }, 'notice')
    const n = await notify(prisma, { userId: a.userId, agentId: a.id, proposalId: p.id, severity: 'notice', title, body: `Condition satisfied. A ${size} ${(pv.account as { environmentLabel?: string }).environmentLabel ?? ''} ${ticket.side === 'BUY' ? 'long/buy' : 'short/sell'} proposal is available for review on ${acctLabel}. No order has been placed.`, dedupeKey: `prop:${p.id}`, channels: policy.notifications.channels })
    await decision(prisma, a, 'NOTIFIED', `Notification ${n.suppressed ? `suppressed externally (${n.suppressed}); in-app kept` : 'delivered in-app'}`, { proposalId: p.id, ...n })
    return 'AWAITING_APPROVAL'
  }

  // ---------------- internal simulation ledger (never an exchange) ----------------
  private async simEntry(a: AgentRow, policy: AgentPolicy, triggerId: string, r: EvalResult): Promise<string> {
    const st = ((await this.prisma.agent.findUniqueOrThrow({ where: { id: a.id }, select: { state: true } })).state ?? {}) as AgentStateJson
    const sim: SimLedger = st.sim ?? { cash: Number(policy.simCapitalUsd), qty: 0, entry: null, realizedPnl: 0, trades: 0 }
    if (sim.qty !== 0 || r.price === null || !policy.action) { await decision(this.prisma, a, 'SIM_SKIPPED', 'SIMULATED: condition met but a simulated position is already open', { triggerId }); return 'TRIGGERED' }
    const fee = Number((FEE_ASSUMPTION[`${(a.marketKey ?? 'binance|spot').split('|').slice(0, 2).join(':')}`] ?? dec('0.001')).toFixed())
    const notional = Math.min(policy.action.sizing.type === 'notional' ? Number(policy.action.sizing.value) : (sim.cash * (policy.action.sizing.type === 'percent_capital' ? policy.action.sizing.value : 10)) / 100, Number(policy.limits.maxOrderNotionalUsd))
    const px = r.price * (policy.action.side === 'BUY' ? 1.0005 : 0.9995)
    const qty = (notional / px) * (policy.action.side === 'BUY' ? 1 : -1)
    sim.cash -= Math.abs(qty) * px * fee; sim.qty = qty; sim.entry = px; sim.trades++
    await this.guarded(a, 'sim', async tx => {
      await tx.agentSimTrade.create({ data: { agentId: a.id, userId: a.userId, side: policy.action!.side, qty: String(Math.abs(qty)), price: String(px), fee: String(Math.abs(qty) * px * fee), reason: 'entry signal' } })
      await tx.agent.update({ where: { id: a.id }, data: { state: toJsonSafe({ ...st, sim }) as Prisma.InputJsonValue } })
    })
    await decision(this.prisma, a, 'SIM_EXECUTED', `SIMULATED ${policy.action.side} ${Math.abs(qty).toFixed(6)} @ ${px.toFixed(2)} on the isolated HELM ledger (not an exchange)`, { triggerId, price: px, qty }, 'notice')
    await notify(this.prisma, { userId: a.userId, agentId: a.id, severity: 'info', title: `HELM Agent: ${a.name}`, body: `SIMULATED ${policy.action.side} at ${px.toFixed(2)} on the HELM simulated ledger. Nothing was sent to an exchange.`, dedupeKey: `sim:${triggerId}`, channels: ['in_app'] })
    return 'TRIGGERED'
  }

  private async simExits(a: AgentRow, policy: AgentPolicy, st: AgentStateJson, cache: SeriesCache, now: Date) {
    const fresh = ((await this.prisma.agent.findUniqueOrThrow({ where: { id: a.id }, select: { state: true } })).state ?? {}) as AgentStateJson
    const sim = fresh.sim
    if (!sim || sim.qty === 0 || sim.entry === null || !policy.action) { if (sim) st.sim = sim; return }
    const bar = cache.candles[cache.candles.length - 1]!
    const long = sim.qty > 0
    const stop = policy.action.stopLossPct ? sim.entry * (long ? 1 - policy.action.stopLossPct / 100 : 1 + policy.action.stopLossPct / 100) : null
    const tp = policy.action.takeProfitPct ? sim.entry * (long ? 1 + policy.action.takeProfitPct / 100 : 1 - policy.action.takeProfitPct / 100) : null
    let exitPx: number | null = null, reason = ''
    if (stop !== null && (long ? bar.low <= stop : bar.high >= stop)) { exitPx = long ? Math.min(bar.close, stop) : Math.max(bar.close, stop); reason = 'stop' }
    else if (tp !== null && (long ? bar.high >= tp : bar.low <= tp)) { exitPx = tp; reason = 'take profit' }
    else if (policy.strategy.exit && evaluateAt(policy.strategy.exit, cache, cache.candles.length - 1, {}, now.getTime()).satisfied) { exitPx = bar.close; reason = 'exit rule' }
    if (exitPx === null) { st.sim = sim; return }
    const pnl = (exitPx - sim.entry) * sim.qty - Math.abs(sim.qty) * exitPx * 0.001
    await this.guarded(a, 'sim', tx => tx.agentSimTrade.create({ data: { agentId: a.id, userId: a.userId, side: long ? 'SELL' : 'BUY', qty: String(Math.abs(sim.qty)), price: String(exitPx), fee: String(Math.abs(sim.qty) * exitPx * 0.001), pnl: String(pnl), reason } }))
    st.sim = { ...sim, cash: sim.cash + pnl, qty: 0, entry: null, realizedPnl: sim.realizedPnl + pnl }
    await decision(this.prisma, a, 'SIM_EXECUTED', `SIMULATED exit (${reason}) @ ${exitPx.toFixed(2)}, PnL ${pnl.toFixed(2)} (isolated ledger)`, { price: exitPx, pnl, reason })
  }

  // ---------------- housekeeping ----------------
  private async expireProposals() {
    const now = this.now()
    const exp = await this.prisma.agentProposal.findMany({ where: { status: { in: ['OPEN', 'REVIEWING'] }, expiresAt: { lte: now } }, take: 100 })
    for (const p of exp) {
      const r = await this.prisma.agentProposal.updateMany({ where: { id: p.id, status: { in: ['OPEN', 'REVIEWING'] } }, data: { status: 'EXPIRED' } })
      if (r.count) {
        await decision(this.prisma, { id: p.agentId, userId: p.userId, currentVersion: p.version }, 'PROPOSAL_EXPIRED', `Proposal ${p.id} expired without confirmation. It will never execute.`, { proposalId: p.id })
        await this.prisma.agent.updateMany({ where: { id: p.agentId, runState: 'AWAITING_APPROVAL' }, data: { runState: 'WAITING' } })
      }
    }
  }

  private async housekeeping() {
    // Reconcile agent-linked orders whose final state or protection is not yet verified (never resubmits).
    const open = await this.prisma.agentProposal.findMany({ where: { status: 'EXECUTED', orderId: { not: null }, updatedAt: { gt: new Date(Date.now() - 24 * 3600_000) } }, take: 20 })
    for (const p of open) {
      const res = (p.result ?? {}) as { orderStatus?: string; protection?: string | null; reconciledAt?: string }
      const pending = ['UNKNOWN', 'RECONCILING', 'ACCEPTED', 'SUBMITTING', 'PARTIALLY_FILLED'].includes(res.orderStatus ?? '') || ['PROTECTION_SUBMITTED', 'PLANNED'].includes(res.protection ?? '')
      if (!pending) continue
      try {
        const r = await refreshOrder(this.ctx, p.userId, p.orderId!)
        const rc = r.receipt as { status: string; protection: { state?: string } | null; filledQuantity: string; avgFillPrice: string | null }
        await this.prisma.agentProposal.update({ where: { id: p.id }, data: { result: toJsonSafe({ ...res, orderStatus: rc.status, filledQuantity: rc.filledQuantity, avgFillPrice: rc.avgFillPrice, protection: rc.protection?.state ?? null, reconciledAt: new Date().toISOString() }) as Prisma.InputJsonValue } })
        if (rc.status !== res.orderStatus) await decision(this.prisma, { id: p.agentId, userId: p.userId, currentVersion: p.version }, 'RECONCILED', `Order reconciled with the exchange: ${res.orderStatus} → ${rc.status}`, { orderId: p.orderId })
      } catch { /* retried next cycle */ }
    }
    // Retention: high-frequency telemetry kept 3 days (and at most the latest 500 per agent); decisions/audit kept.
    await this.prisma.agentEvaluation.deleteMany({ where: { at: { lt: new Date(Date.now() - 3 * 86_400_000) } } })
    await this.prisma.$executeRaw`DELETE FROM "AgentEvaluation" e USING (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY "agentId" ORDER BY at DESC) rn FROM "AgentEvaluation") x WHERE rn > 500) d WHERE e.id = d.id`
    await this.prisma.workerHeartbeat.deleteMany({ where: { lastBeatAt: { lt: new Date(Date.now() - 7 * 86_400_000) } } })
  }
}

function advisoryIdeas(p: AgentPolicy, m: AccountMetrics | null): string[] {
  const out: string[] = []
  if (p.category === 'guardian' && m?.unprotected.length) out.push(`add a protective stop to ${m.unprotected.map(u => u.instrumentId.split(':')[2]).join(', ')}`)
  if (p.action?.kind === 'entry') out.push(`${p.action.side === 'BUY' ? 'open a long/buy' : 'open a short/sell'} of up to $${p.limits.maxOrderNotionalUsd}${p.action.stopLossPct ? ` with a ${p.action.stopLossPct}% stop` : ''}`)
  if (!out.length) out.push('review the position and your risk limits in HELM')
  return out
}

export async function workerHealth(prisma: PrismaClient) {
  const beats = await prisma.workerHeartbeat.findMany({ where: { stoppedAt: null }, orderBy: { lastBeatAt: 'desc' }, take: 5 })
  const fresh = beats.filter(b => Date.now() - b.lastBeatAt.getTime() < 60_000)
  const kill = await killSwitch(prisma)
  return {
    status: kill.on ? 'KILL_SWITCH' : fresh.length ? 'HEALTHY' : beats.length ? 'STALE' : 'OFFLINE',
    healthy: !kill.on && fresh.length > 0,
    workers: beats.map(b => ({ id: b.workerId.replace(/-[0-9]+-[a-f0-9]+$/, ''), mode: b.mode, version: b.version, lastBeatAt: b.lastBeatAt, ageSec: Math.round((Date.now() - b.lastBeatAt.getTime()) / 1000), startedAt: b.startedAt, stats: b.stats })),
    killSwitch: kill,
    note: fresh.length ? 'Worker heartbeat is fresh; agents are being evaluated.' : 'No fresh worker heartbeat: agents are NOT being evaluated right now (monitoring offline).',
  }
}
export { agentView }
