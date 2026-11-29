/**
 * Agent lifecycle (persisted `Agent.status`) and runtime phase (`Agent.runState`).
 * status:   DRAFT → ACTIVE ⇄ PAUSED → (COMPLETED | EXPIRED | DISABLED | ERROR) → ARCHIVED
 * runState: WAITING (for condition) · EVALUATING · TRIGGERED · AWAITING_APPROVAL · BLOCKED_BY_RISK · STALE_DATA · IDLE
 */
export const AGENT_STATUSES = ['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'EXPIRED', 'DISABLED', 'ERROR', 'ARCHIVED'] as const
export type AgentStatus = (typeof AGENT_STATUSES)[number]
export const RUN_STATES = ['IDLE', 'EVALUATING', 'WAITING', 'TRIGGERED', 'AWAITING_APPROVAL', 'BLOCKED_BY_RISK', 'STALE_DATA'] as const
export type RunState = (typeof RUN_STATES)[number]

export const AGENT_TRANSITIONS: Record<AgentStatus, AgentStatus[]> = {
  DRAFT: ['ACTIVE', 'ARCHIVED'],
  ACTIVE: ['PAUSED', 'COMPLETED', 'EXPIRED', 'DISABLED', 'ERROR'],
  PAUSED: ['ACTIVE', 'DISABLED', 'EXPIRED', 'ARCHIVED'],
  COMPLETED: ['ARCHIVED', 'ACTIVE'],
  EXPIRED: ['ARCHIVED'],
  DISABLED: ['ACTIVE', 'ARCHIVED'],
  ERROR: ['ACTIVE', 'PAUSED', 'DISABLED', 'ARCHIVED'],
  ARCHIVED: [],
}
export const canTransition = (from: AgentStatus, to: AgentStatus) => from === to || AGENT_TRANSITIONS[from].includes(to)
/** Only ACTIVE agents are scheduled; every other status creates no evaluations and no proposals. */
export const isSchedulable = (s: string) => s === 'ACTIVE'

export const PROPOSAL_STATUSES = ['OPEN', 'REVIEWING', 'EXECUTED', 'DISMISSED', 'EXPIRED', 'BLOCKED', 'SIMULATED', 'FAILED'] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]
