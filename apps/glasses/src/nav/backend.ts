import type { PreviewResp, Receipt, Ticket } from '../api'
import type { Acct, ActivityPayload, PortfolioPayload, Prefs, Snapshot, VenueQuote, WatchItem } from '../ux/types'

/** Voice context sent with every command so "this position" / "make it fifty" bind to explicit state, never a guess. */
export interface VoiceContext {
  screen: string
  accountId?: string | null
  asset?: string | null
  positionKey?: string | null
  draft?: Partial<Ticket> | null
  proposalId?: string | null
  eventId?: string | null
}
export type VoiceAction =
  | { kind: 'navigate'; target: 'home' | 'portfolio' | 'positions' | 'holdings' | 'account' | 'position' | 'market' | 'venues' | 'activity' | 'receipt' | 'unprotected' | 'risk' | 'emergency' | 'liquidation'; accountId?: string; asset?: string; positionKey?: string; providers?: string[] }
  | { kind: 'propose'; ticket: Ticket; summary: string }
  | { kind: 'protect'; accountId: string; instrumentId: string; stopOffsetPercent: string; summary: string }
  | { kind: 'clarify'; question: string; options: Array<{ id: string; label: string }>; field: 'account' | 'asset' | 'position' | 'size' }
  | { kind: 'reject'; message: string }
export interface VoiceResult { transcript: string; sttProvider: string; sttLabel: string | null; interpretation: string; action: VoiceAction }

/** HELM Agent summary for the G2 Agents section (server-side agents keep running without the glasses). */
export interface AgentSummary {
  active: number; paused: number; monitoring: string; workerAgeSec: number | null; awaitingReview: number
  proposals: Array<{ id: string; agentName: string; status: string; side: string | null; notionalUsd: string | null; instrumentId: string | null; account: string; createdAt: string; expiresAt: string }>
  agents: Array<{ id: string; name: string; status: string; runState: string; lastOutcome: string | null; lastEvaluatedAt: string | null }>
  riskEvents: Array<{ agentName: string; kind: string; message: string; at: string }>
}
/** Ask HELM (G2 conversation). The server prepares previews / drafts only; G2 shows text + the next safe step. */
export interface AskCard { kind: 'preview' | 'agent_draft' | 'agent_control' | 'clarify' | 'info' | 'market' | 'market_brief' | 'price_alert'; data: Record<string, any> }
export interface AskResult { conversationId: string | null; transcript?: string; text: string; cards: AskCard[]; engine: string; provider: string | null; model: string | null; fallback: string | null; needsTyping?: boolean; message?: string }
/** Everything the controller needs from HELM. The G2 app implements it over HTTP; the landing demo and onboarding practice implement it locally. */
export interface HelmBackend {
  readonly kind: 'live' | 'sample' | 'practice'
  /** Whether confirmations may execute (false in read-only mirrors). */
  readonly canExecute: boolean
  accounts(): Promise<Acct[]>
  portfolio(): Promise<{ portfolio: PortfolioPayload; accountErrors: Array<{ accountId: string; error: string }> }>
  activity(): Promise<ActivityPayload>
  ackEvent(id: string): Promise<void>
  dismissEvent(id: string): Promise<void>
  watchlist(assets: string[]): Promise<WatchItem[]>
  snapshot(asset: string): Promise<Snapshot>
  venues(asset: string, product: 'spot' | 'perp', sizeUsd?: number | null): Promise<VenueQuote[]>
  preview(t: Ticket): Promise<PreviewResp>
  protectPreview(b: { accountId: string; instrumentId: string; stopOffsetPercent: string }): Promise<PreviewResp>
  confirm(p: PreviewResp, idempotencyKey: string): Promise<{ receipt: Receipt }>
  refreshOrder(orderId: string): Promise<Receipt>
  receipts(): Promise<Receipt[]>
  compass(): Promise<{ compass: any; netLiquidationUsd: string }>
  policy(): Promise<{ policy: Record<string, string | number | null | string[]>; version: number }>
  emergency(): Promise<Array<{ kind: string; accountId: string; instrumentId: string; detail: string }>>
  recipes(): Promise<Array<{ id: string; name: string; summary: string }>>
  prefs(): Promise<Prefs>
  savePrefs(patch: Partial<Prefs>): Promise<Prefs>
  setActive(accountId: string): Promise<void>
  voice(input: { transcript?: string; audioBase64?: string; sampleRate?: number }, ctx: VoiceContext): Promise<VoiceResult>
  agents(): Promise<AgentSummary>
  agentAction(id: string, action: 'pause' | 'resume'): Promise<void>
  pauseAllAgents(): Promise<number>
  /** Opportunity → fresh preview with a new single-use token (the proposal itself is never a token). */
  reviewAgentProposal(id: string): Promise<PreviewResp>
  dismissAgentProposal(id: string): Promise<void>
  ask(input: { transcript?: string; audioBase64?: string; sampleRate?: number }, conversationId: string | null): Promise<AskResult>
  /** Saves an Ask HELM agent draft; activate=true is the user's explicit approval (agents still never execute). */
  saveAgentDraft(name: string, policy: Record<string, unknown>, activate: boolean): Promise<{ id: string }>
  enablePriceAlert?(draft: { assetId: string; direction: 'above' | 'below'; thresholdUsd: number }): Promise<unknown>
}
