# Deployment

**Current status (29 Nov 2026, 14:50 IST):** **HELM Agents + Intelligence are live** on the production companion and API (on top of UX 2.0), with the inline agent worker running. Live trading stays off; agents never execute without an explicit user confirm. `helm.ehpk` has been built but **not uploaded** to Even Hub. The UX 2.0 preview services are still up and were not removed.

| | |
|---|---|
| Companion (production) | https://helm-silk-rho.vercel.app |
| API (production) | https://helm-api-v8lu.onrender.com |
| API health | https://helm-api-v8lu.onrender.com/health |
| Repo (`main`) | https://github.com/rishu4436/helm |
| UX 2.0 preview companion (kept) | https://helm-git-feature-helm-ux-v2-rishu4436s-projects.vercel.app |
| UX 2.0 preview API (kept) | https://helm-api-ux2-preview.onrender.com |

Production is commit `6d5f4d9` (`feature/helm-agents` fast-forwarded into `main` at 14:31:52 IST).

| Piece | Production id | Notes |
|---|---|---|
| Git `main` | `6d5f4d9` | Fast-forward from `6f08a1f`. |
| Neon `main` (`br-purple-math-biol1pnu`) | migrations `helm_agents` (checksum `2b9b18bf…53b1`) and `helm_intelligence` (`f630db88…1129`) applied ~14:30 IST, **before** the API deploy | Applied through the Neon SQL API as guarded, transactional `DO` blocks and recorded in `_prisma_migrations`. Schema parity with the agents preview branch: 479 columns, 101 indexes, 46 foreign keys. Additive only. The production Neon password was **not** rotated (not approved). |
| Render `helm-api` (`srv-dc2no8c0916s73alk0v0`) | deploy `dep-dc5ukb4o3iic73djd5jg` (live 29 Nov 2026, 14:34:21 IST) | New env: `HELM_AGENT_WORKER=inline`, `HELM_ADMIN_TOKEN` (48 chars, stored only in the operator's secret store), `HELM_KEEPALIVE_URL=https://helm-api-v8lu.onrender.com` (base URL; the server appends `/health`). `/health/worker`: HEALTHY, 1 inline worker. |
| Vercel `helm` | deployment `dpl_DqpzBxFd3r4tFZdupzpeBLwaUMhe` (READY 29 Nov 2026, 14:33:58 IST) | Aliased to https://helm-silk-rho.vercel.app. Production client bundle references only `helm-api-v8lu.onrender.com` (the preview API is used only when `NEXT_PUBLIC_VERCEL_ENV === 'preview'`). |

Keep-alive (so the inline agent worker keeps running on the free plan): the API pings its own `/health` every 10 min (`HELM_KEEPALIVE_URL`), and `.github/workflows/keepalive.yml` pings production `/health` every 10 min as a backup. The agents preview API keep-alive is set to `off` (deploy `dep-dc5ukc95efls7392svk0`) so production + preview do not exceed the shared 750 free instance hours per month. Emergency stop: `HELM_AGENT_KILL_SWITCH=true` or `POST /v1/admin/agents/kill-switch` with the `x-helm-admin-token` header (404 without it).

Production smoke after go-live (14:36–14:50 IST): see `evidence/agents/production/results.md`. All PASS: health + worker, API smoke 13/13, agent acceptance on Binance SIMULATED, Playwright hosted 9/9 (hosted smoke, agents flow, Try HELM Basic replay, Ask HELM, OKX form).

**Rollback for this release:** Vercel → `dpl_8zFuWhpnXwUX2HzDiqPcbFRCz3nm`, Render → `dep-dc5rou17lnhs73d3gvr0` (previous UX 2.0 release below). The new tables can stay; the older code ignores them.

### Previous release (UX 2.0, 29 Nov 2026, 11:19 IST)

Production is commit `9923b26` (`Preview smoke re-run after cold-start redeploy…`).

| Piece | Production id | Notes |
|---|---|---|
| Git `main` | `9923b26` | Fast-forwarded from `dc718ae` (21 commits). gitleaks: 0 leaks. |
| Vercel project `helm` (`prj_pqMYJFxGX9Wb0x6p1Z9Hh8ANFxSe`) | deployment `dpl_8zFuWhpnXwUX2HzDiqPcbFRCz3nm` (READY 29 Nov 2026, 11:17:55 IST) | Alias https://helm-silk-rho.vercel.app. `NEXT_PUBLIC_HELM_API` = `https://helm-api-v8lu.onrender.com`. The project is still not Git-linked, so production companion deploys are created with `create_deployment`. Preview builds still call the preview API (`NEXT_PUBLIC_VERCEL_ENV === 'preview'`). |
| Render `helm-api` (`srv-dc2no8c0916s73alk0v0`) | deploy `dep-dc5rou17lnhs73d3gvr0` (live 29 Nov 2026, 11:18:34 IST) | `/health` returns `status: ok`, `db: ok`, `liveTrading: false`. Auto-deploy is set to `main`, but the Git push did **not** start a deploy (same as after earlier `main` commits). This release was triggered through the Render API, which is how the original production deploys were created too. The start command does not run `prisma migrate deploy`; schema changes are applied to Neon first. |
| Neon project `helm` (`mute-band-45994041`), branch `main` (`br-purple-math-biol1pnu`) | migration `20261125061943_ux2_prefs_activity` recorded 29 Nov 2026, 11:15:28 IST | Checksum `892c1062a3c730a48ce8ad7b20ceee7a7f6cae71678d4450752befbcdf4544db` (matches the preview branch). Adds `UserPreference`, `ActivityMark`, and `PulseEvent.acknowledgedAt`. Applied through the Neon SQL API because this box cannot reach Postgres directly. |

Public visitors use **SIMULATED** accounts (or their own demo keys). The owner's Binance/Bybit demo keys are **not** stored on the hosted Vercel or Render services. Vercel production/preview/development env vars contain only `NEXT_PUBLIC_HELM_API` (the public API URL). `HELM_LIVE_TRADING=false`. Spoken commands on the free hosted API fall back to typed input or a labelled TEST STT. A GitHub Actions cron pings `/health` every 10 minutes so the free Render service does not sleep.

## HELM Agents + Intelligence preview (branch `feature/helm-agents`)

This was the pre-release preview; the same code is now in production (see the top). The preview infrastructure is kept:

| Piece | Preview | Notes |
|---|---|---|
| Companion | https://helm-git-feature-helm-agents-rishu4436s-projects.vercel.app (Vercel `dpl_7oDAiceHLRX4HAK6McXwEo2bFgxH`, target preview) | Preview builds call the agents preview API (`NEXT_PUBLIC_VERCEL_ENV === 'preview'` → `PREVIEW_API`). |
| API + inline worker | https://helm-api-agents-preview.onrender.com (Render free web service `srv-dc5t2hkipgvc73b1m2i0`, Singapore) | `HELM_AGENT_WORKER=inline`, `HELM_LIVE_TRADING=false`, self keep-alive `HELM_KEEPALIVE_URL` (10 min). Health: `/health`, `/health/worker`, `/v1/agents/worker/health`. Deploys are triggered via the Render API (auto-deploy off). |
| Database | Neon project `mute-band-45994041`, branch `helm-agents-preview` (`br-old-smoke-binq1ip3`) | Migrations `20261129064651_helm_agents`, `20261129073102_helm_intelligence` applied with `prisma migrate deploy` over the **direct** (non-pooler) URL — the pooler breaks Prisma's advisory lock (P1002). Role password rotated 29 Nov 12:59 IST. |
| UX 2.0 preview API | https://helm-api-ux2-preview.onrender.com | Neon branch `ux-v2-preview` role password rotated 29 Nov 12:59 IST; service redeployed with the new `DATABASE_URL` (live 13:01 IST), `/health` → `db: ok`. |

No exchange keys and no LLM keys are stored on any hosted service. Hosted users connect their own Demo/Paper keys or use SIMULATED accounts, and their own cloud AI key (local Ollama/LM Studio endpoints are refused on public servers).

### Free-tier operating limits (actual)
- Render free web service: 0.1 CPU / 512 MB, sleeps after ~15 min idle (prevented by keep-alive), restarts on deploy/maintenance (agents resume from persisted state; missed bars are not back-filled as triggers), 750 free instance hours per **workspace** per month — the keep-alive uses ~720, so a second always-awake free service in the same workspace would exhaust the allowance. No persistent disk, no STT sidecar.
- Neon free: 0.5 GB storage per project, compute scales to zero (first query after idle ~0.5–2 s), shared across branches.
- Vercel hobby: preview deployments free; not for commercial use.
- Cost so far: **$0**. Recommended paid path for real 24/7 monitoring: Render Starter web ($7/mo) + Background Worker ($7/mo) or one small VM; Neon Launch (~$19/mo) only if storage/compute limits are hit. AI cost to the operator: **$0** by design (BYOK).

### Self-hosted Linux
```bash
git clone https://github.com/rishu4436/helm && cd helm
cp .env.example .env          # set HELM_CREDENTIAL_KEY and HELM_SESSION_SECRET: openssl rand -base64 32
docker compose up -d db && docker compose run --rm migrate
docker compose up -d api worker companion     # optional: docker compose --profile stt up -d stt
curl localhost:4000/health && curl localhost:4000/health/worker
```
Without Docker: Node 22 + pnpm 10, Postgres 16+, `pnpm install`, `pnpm --filter @helm/api db:deploy`, then `pnpm --filter @helm/api start` and `pnpm --filter @helm/api worker` (systemd unit in `AGENT-WORKER.md`). For local LLMs set `HELM_AI_ALLOW_LOCAL=1` only on a single-owner machine.
The Dockerfiles/compose file are **not build-verified on this box** (no Docker available here); the same commands run natively in the verified local stack.

### Migrating to a persistent cloud worker
1. Create a Render Background Worker (or VM/container) from the repo with start command `pnpm --filter @helm/api worker`, same `DATABASE_URL` + `HELM_CREDENTIAL_KEY`.
2. Wait until `/v1/agents/worker/health` lists it with a fresh heartbeat (leases make overlap with the inline worker safe).
3. Set the API's `HELM_AGENT_WORKER=off` and remove `HELM_KEEPALIVE_URL`; redeploy the API.

### Migrations, backup, rollback
- Apply schema first: `DATABASE_URL=<direct url> pnpm --filter @helm/api db:deploy`. Both agent/AI migrations are additive.
- Backups: Neon point-in-time restore (history window depends on the Neon plan; the free plan keeps only a short window) and/or `pg_dump` nightly for self-hosted (`docker compose exec db pg_dump -U helm helm > helm-$(date +%F).sql`).
- Rollback: redeploy the previous Render deploy / Vercel deployment; the new tables can stay (older code ignores them). Emergency stop for agents without rollback: `HELM_AGENT_KILL_SWITCH=true` or the admin kill-switch route.
- Done on 29 Nov 2026 with the owner's approval (see the top): merge `feature/helm-agents` → `main`, apply the two migrations to Neon `main`, set `HELM_AGENT_WORKER` and (optionally) `HELM_ADMIN_TOKEN` on `helm-api`, redeploy API and companion.

### Production smoke (29 Nov 2026)

Automated, no human participants. Only HELM-simulated accounts were used for preview/confirm.

- API smoke **11/11 PASS** against https://helm-api-v8lu.onrender.com: health, guest Try the demo, portfolio, activity, preferences, market snapshot, simulated preview, simulated confirm (FILLED), single-use confirm token (409), voice refuses withdrawal, OKX simulated connect (201, no region block). Evidence: `evidence/ux-v2/production/api-smoke.json`.
- Playwright `hosted-smoke.spec.ts` **3/3 PASS** against https://helm-silk-rho.vercel.app (landing simulated receipt, register, try-demo preview + confirm).
- Extra browser check **PASS**: Exchanges page shows the OKX card beside Binance and Bybit, with Demo API key, secret and passphrase fields plus **Add OKX (SIMULATED)**. No “banned in India” block.

### Rollback

What was actually serving production **before** this go-live (not later `main` commits, which had not been deployed):

| Piece | Previous production | How to restore |
|---|---|---|
| Git `main` | `dc718ae` (public-URL docs also at `729b08f`) | `git revert` / reset `main` only if you also want the repository to match. Optional for a site rollback. |
| Vercel production alias | `dpl_AWxv11mPx6jgGUwtecYFJEodrEZS` at commit `cbcf580` (first production companion; a rollback candidate) | In the Vercel dashboard or with `request_rollback` / `vercel rollback dpl_AWxv11mPx6jgGUwtecYFJEodrEZS`. This restores https://helm-silk-rho.vercel.app to the pre-UX 2.0 site. |
| Render `helm-api` | `dep-dc2npiec6qcc73fip480` at commit `cbcf580` | Rollback or redeploy that deploy id in the Render dashboard. There was no Render deploy of `dc718ae`; rolling the API back to `cbcf580` matches what was live. |
| Neon `main` | migrations through `20261124102447_protection_recovery` only | The UX 2.0 migration is additive. A rolled-back API can run against the new tables. Prefer leaving the schema in place. Only drop `UserPreference`, `ActivityMark`, `PulseEvent.acknowledgedAt` and the `_prisma_migrations` row `20261125061943_ux2_prefs_activity` if you deliberately need the old schema. |

Keep the preview companion, preview API, and Neon branch `ux-v2-preview` (`br-fancy-rice-bilij98v`) unless you decide to remove them later.

## Local stack (what the demo uses)

| Service | Port | Start |
|---|---|---|
| Postgres 17 (`helm_dev`, `helm_test`, user `helm`) | 5444 | `scripts/dev-up.sh` |
| STT sidecar (faster-whisper `base.en`) | 8178 (loopback) | `scripts/dev-up.sh` (`services/stt`) |
| HELM API | 4000 | `scripts/dev-up.sh` (`--restart-api` kills it by PID first) |
| Companion | 3000 | `pnpm dev:companion`, or prod: `pnpm --filter @helm/companion build && npx next start -p 3000` (restart after every rebuild, or stale chunks are served) |
| Glasses dev server | 5173 | `pnpm dev:glasses` |
| Even Hub simulator | automation 9898 | `npx evenhub-simulator --no-glow --automation-port 9898 http://localhost:5173` (from `apps/glasses`; Linux needs `libwebkit2gtk-4.1-0`) |

## Packaging the G2 plugin

```bash
cd apps/glasses && pnpm run pack      # tsc + vite build + evenhub pack app.json dist -o helm.ehpk
```

The plugin reads the API base URL from `VITE_HELM_API` at build time (default `http://localhost:4000`, see `apps/glasses/src/api.ts`). For a phone test on the same network, point it at the machine's LAN address. Sideloading needs the Even app developer mode. **NOT RUN on real hardware.**

## Hosted deployment checklist

A possible target that fits this stack: managed Postgres, the API as a Node service, and the companion as a Next.js host. Any public deployment must:

1. Keep `HELM_LIVE_TRADING=false` (any other value makes the guard throw).
2. Set a fresh `HELM_CREDENTIAL_KEY` from a secret manager, never from the repo.
3. Restrict CORS to the companion origin and keep the rate limits at their defaults.
4. Keep the STT sidecar private (loopback or private network).
5. Run `prisma migrate deploy`.
6. Re-run the secret scan before making anything public.
