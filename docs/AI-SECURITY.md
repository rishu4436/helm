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
5. **Endpoint egress guard** (`ssrf.ts`): hosted HELM accepts only `https`, no credentials or query strings in URLs,
   `.local/.internal/localhost`/metadata names refused. Every provider request goes through `pinnedFetch`: the connection's own
   DNS lookup validates **every** resolved address at connect time and the socket uses exactly those addresses (closes the DNS-
   rebinding gap; IP literals are validated too). Blocked: loopback, RFC 1918, CGNAT, link-local, benchmark, multicast, and IPv6
   loopback/ULA/link-local/site-local/documentation plus IPv4-mapped/compatible, NAT64 (64:ff9b::/96), 6to4 and Teredo forms;
   cloud metadata (169.254/16, 100.100.100.200, fd00:ec2::/64) is refused even on self-hosted. Redirects are refused, responses
   are capped at 2 MiB, hard timeout ≤ 90 s.
   **Keys are bound to their origin**: the AES-GCM AAD includes the endpoint origin and `keyOrigin` is stored; a key is never
   sent to a different origin. Changing a connection's base URL deletes the stored key (status `NEEDS_KEY`) until re-entered.
6. **Isolation** — conversations, messages, usage and connections are scoped by user id on every query; cross-user probes in the
   load test returned 0 leaks (`docs/MULTIUSER-TESTING.md`).
7. **Data sent to the user's provider** — the user's question, recent conversation turns and the tool results needed to answer
   (e.g. balances when asked about the portfolio). Users choose the provider and can delete conversations
   (`DELETE /v1/ai/conversations/:id`) or revoke the key. On G2, privacy mode masks dollar amounts on screen.
8. **Hard limits** — before **each** provider request (every step of the tool loop, STT and capability probes) HELM reserves one
   request plus the estimated tokens with a single conditional `UPDATE` on today's usage row; if it would exceed the daily
   request or token limit, nothing is sent. Actual usage is reconciled afterwards. Concurrent requests cannot exceed the limit.
9. **Fallback consent** — only the default connection is used. Other connections are tried only if the user opts them into an
   explicit, ordered fallback list (Settings → AI). Portfolio context (balances, positions, orders, history) is sent only to
   connections with `portfolioAccess` (default: on only for the user's first/default connection); others get market tools only.
10. **Capability probes** — the connection test checks a basic reply, a harmless tool call (`helm_probe_echo`) and structured JSON
   intent output, and stores `FULL / LIMITED / UNAVAILABLE`. Only `FULL` models may use tools or drive actions; `LIMITED` and
   not-yet-tested (`UNTESTED`, incl. connections created before this change) models answer only, and actions go through the
   deterministic no-LLM parser. Re-run Test to upgrade.
