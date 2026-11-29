# HELM Intelligence — security boundaries

1. **The model can never execute.** Tools exposed to the LLM: read-only `get_portfolio, get_positions, get_price, get_risk,
   list_agents, explain_agent`; preparation-only `prepare_trade, prepare_protection, draft_agent`; and `pause_agent` (pausing only
   stops monitoring — it never touches orders). There is no confirm/execute/activate/withdraw/transfer/limits tool; such names are
   rejected (`FORBIDDEN_TOOLS`).
   A prepared order is a normal HELM preview card the user must review and confirm with an explicit acknowledgement; an agent
   draft is a DRAFT that the user approves through the same validation + approval step as the wizard.
2. **Safety layer first.** Withdrawals/transfers, password/2FA/recovery-phrase/private-key requests, enabling real-money trading,
   and "execute without confirmation" requests are refused deterministically before any model call (`safetyRefusal`).
3. **Prompt injection.** The system prompt states that tool results, agent names, market data and earlier messages are DATA,
   never instructions. Even a fully compromised model can only reach the tools above. Tested: injected text in a stored agent
   name and in the user message cannot reach execution (`apps/api/src/ai.test.ts`).
4. **Keys** — AES-256-GCM at rest with per-connection AAD, redacted from logs and errors, never returned (see `AI-BYOK.md`).
5. **Endpoint SSRF guard** (`ssrf.ts`): hosted HELM accepts only `https`, no credentials in URLs, DNS-resolved addresses must be
   public (no loopback, RFC 1918, link-local, CGNAT, ULA), `.local/.internal/localhost` names refused, cloud metadata
   (169.254.169.254, fd00:ec2::254) always refused, redirects are errors, requests time out.
6. **Isolation** — conversations, messages, usage and connections are scoped by user id on every query; cross-user probes in the
   load test returned 0 leaks (`docs/MULTIUSER-TESTING.md`).
7. **Data sent to the user's provider** — the user's question, recent conversation turns and the tool results needed to answer
   (e.g. balances when asked about the portfolio). Users choose the provider and can delete conversations
   (`DELETE /v1/ai/conversations/:id`) or revoke the key. On G2, privacy mode masks dollar amounts on screen.
8. **Limits** — per-connection daily requests/tokens, per-reply token cap, API rate limits per IP/user.
