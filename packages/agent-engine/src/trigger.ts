import type { AgentPolicy } from './schema'
import type { EvalResult } from './evaluate'

/** Persisted per-agent trigger state (in Agent.state). */
export interface TriggerState {
  lastKey: number | null
  lastSatisfied: boolean | null
  consecutive: number
  armed: boolean
  triggerCount: number
  lastTriggerAt: number | null
  prevScalars: Record<string, number>
}
export const initialTriggerState = (m: AgentPolicy['monitoring']): TriggerState => ({ lastKey: null, lastSatisfied: null, consecutive: 0, armed: m.triggerOn === 'level', triggerCount: 0, lastTriggerAt: null, prevScalars: {} })

export type TriggerOutcome = 'TRIGGERED' | 'NOT_MET' | 'MISSING_DATA' | 'DUPLICATE' | 'OUT_OF_ORDER' | 'COOLDOWN' | 'NOT_REARMED' | 'DEBOUNCING' | 'MAX_TRIGGERS'
export interface TriggerDecision { fire: boolean; outcome: TriggerOutcome; reason: string; next: TriggerState; dedupeKey: string }

/**
 * Level vs edge semantics:
 *  - level: fires while the condition holds (subject to debounce, cooldown and re-arming after a false evaluation).
 *  - edge:  fires only on a false → true transition that was actually observed (a condition that is already true
 *           when the agent starts does NOT fire until it has been false at least once).
 * `evalKey` identifies the data point (completed-bar open time; for account-only strategies the evaluation bucket).
 * The same key is never processed twice, and older keys are ignored (out-of-order protection).
 */
export function decideTrigger(m: AgentPolicy['monitoring'], s: TriggerState, r: EvalResult, evalKey: number, now = Date.now()): TriggerDecision {
  const key = String(evalKey)
  const keep = (outcome: TriggerOutcome, reason: string, next: TriggerState = s): TriggerDecision => ({ fire: false, outcome, reason, next, dedupeKey: key })
  if (s.lastKey !== null && evalKey < s.lastKey) return keep('OUT_OF_ORDER', 'Older data point than the last evaluation; ignored')
  if (s.lastKey !== null && evalKey === s.lastKey) return keep('DUPLICATE', 'This data point was already evaluated')
  const base: TriggerState = { ...s, lastKey: evalKey, prevScalars: { ...s.prevScalars, ...r.scalars } }
  if (s.triggerCount >= m.maxTriggers) return keep('MAX_TRIGGERS', `Maximum of ${m.maxTriggers} triggers reached`, base)
  if (r.satisfied === null) return keep('MISSING_DATA', 'Insufficient data; no decision made (state unchanged)', { ...base, consecutive: 0 })
  if (!r.satisfied) return keep('NOT_MET', 'Condition not satisfied', { ...base, lastSatisfied: false, consecutive: 0, armed: true })
  const consecutive = s.consecutive + 1
  const next: TriggerState = { ...base, lastSatisfied: true, consecutive }
  if (consecutive < m.consecutive) return keep('DEBOUNCING', `Condition held ${consecutive}/${m.consecutive} consecutive evaluations`, next)
  const needsArm = m.triggerOn === 'edge' || m.rearm
  if (needsArm && !s.armed) return keep('NOT_REARMED', m.triggerOn === 'edge' ? 'Condition already true; waiting for it to turn false before a new crossing can fire' : 'Waiting for the condition to reset before re-triggering', next)
  if (s.lastTriggerAt !== null && now - s.lastTriggerAt < m.cooldownSec * 1000) return keep('COOLDOWN', `In cooldown (${m.cooldownSec}s after the last trigger)`, { ...next, armed: needsArm ? false : s.armed })
  return { fire: true, outcome: 'TRIGGERED', reason: 'Condition satisfied', dedupeKey: key, next: { ...next, armed: needsArm ? false : true, triggerCount: s.triggerCount + 1, lastTriggerAt: now } }
}
