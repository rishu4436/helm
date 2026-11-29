# Multiuser testing

## Agents + Ask HELM load test (29 Nov 2026, local box)
Script: `scripts/agents-load.ts` → `evidence/agents/load-results.json`. Automated; no human participants. LOCAL API only (never
against hosted services), separate database `helm_load`, guests with HELM-SIMULATED accounts only, inline worker
(batch 25, perUser 3, concurrency 4, tick 5 s). Per level: N users sign in concurrently, each creates 2 agents (one monitor, one
approval-mode on a condition that is immediately true), sends 2 Ask HELM turns (no AI key → deterministic path), then runs
cross-user isolation probes (each user tries to read and pause the next user's agent, read their Ask HELM conversation, and checks its own agent list contains none of theirs — 4 probes per user).

| Users | Active agents | Evaluated | First evaluation p50 / p95 | Proposals | Duplicate-proposal agents | Orders placed | Isolation leaks | Ask HELM p50 / p95 | API RSS |
|---|---|---|---|---|---|---|---|---|---|
| 10 | 20 | 20 | 2.1 / 3.6 s | 10 | 0 | 0 | 0/40 | 311 / 1389 ms | 364→391 MB |
| 25 | 50 | 50 | 9.8 / 16.2 s | 25 | 0 | 0 | 0/100 | 42 / 48 ms | 391→393 MB |
| 50 | 100 | 100 | 10.3 / 28.6 s | 50 | 0 | 0 | 0/200 | 71 / 80 ms | 393→405 MB |
| 100 | 200 | 200 | 30.1 / 67.3 s | 100 | 0 | 0 | 0/400 | 56 / 1791 ms | 413→478 MB |

Findings
- Correctness held at every level: every agent evaluated, exactly one proposal per approval agent, **0 duplicates, 0 orders, 0 isolation leaks**, 0 errors.
- Time-to-first-evaluation grows linearly with the backlog because one worker claims 25 agents per 5 s tick with 4 in parallel
  (≈ 3 evaluations/s including fresh candle fetches at the 100-user level). Rough estimate, not measured as a soak test: at 60 s
  intervals one worker process on this box keeps up with ~150–200 agents; raise `batch`/`HELM_AGENT_CONCURRENCY` or add a second worker (leases make that safe) to scale.
- Guest sign-in (password hashing + simulated account provisioning) dominates setup latency (p50 3.8 s at 100 concurrent).
- The free Render instance (0.1 CPU, 512 MB) is far smaller than this box; expect proportionally lower capacity there. Not load-tested on hosted services by design.

## Integration tests for isolation and races
- `apps/api/src/agents.test.ts`: User A cannot read/control User B's agents, proposals, notifications, backtests; two workers never
  evaluate the same agent; lease reclaim after crash; restart without duplicate proposals.
- `apps/api/src/ai.test.ts`: conversations, configs and usage are per-user; another user's config id cannot be used or tested.
- Earlier UX 2.0 phase: 25 concurrent guests + race tests (15/15), see `TEST-REPORT.md`.
