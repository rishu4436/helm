# Deployment

**Current status (29 Nov 2026, 11:19 IST):** **UX 2.0 is live** on the production companion and API. `helm.ehpk` has been built but **not uploaded** to Even Hub. The UX 2.0 preview services are still up and were not removed.

| | |
|---|---|
| Companion (production) | https://helm-silk-rho.vercel.app |
| API (production) | https://helm-api-v8lu.onrender.com |
| API health | https://helm-api-v8lu.onrender.com/health |
| Repo (`main`) | https://github.com/rishu4436/helm |
| UX 2.0 preview companion (kept) | https://helm-git-feature-helm-ux-v2-rishu4436s-projects.vercel.app |
| UX 2.0 preview API (kept) | https://helm-api-ux2-preview.onrender.com |

Production is commit `9923b26` (`Preview smoke re-run after cold-start redeploy…`).

| Piece | Production id | Notes |
|---|---|---|
| Git `main` | `9923b26` | Fast-forwarded from `dc718ae` (21 commits). gitleaks: 0 leaks. |
| Vercel project `helm` (`prj_pqMYJFxGX9Wb0x6p1Z9Hh8ANFxSe`) | deployment `dpl_8zFuWhpnXwUX2HzDiqPcbFRCz3nm` (READY 29 Nov 2026, 11:17:55 IST) | Alias https://helm-silk-rho.vercel.app. `NEXT_PUBLIC_HELM_API` = `https://helm-api-v8lu.onrender.com`. The project is still not Git-linked, so production companion deploys are created with `create_deployment`. Preview builds still call the preview API (`NEXT_PUBLIC_VERCEL_ENV === 'preview'`). |
| Render `helm-api` (`srv-dc2no8c0916s73alk0v0`) | deploy `dep-dc5rou17lnhs73d3gvr0` (live 29 Nov 2026, 11:18:34 IST) | `/health` returns `status: ok`, `db: ok`, `liveTrading: false`. Auto-deploy is set to `main`, but the Git push did **not** start a deploy (same as after earlier `main` commits). This release was triggered through the Render API, which is how the original production deploys were created too. The start command does not run `prisma migrate deploy`; schema changes are applied to Neon first. |
| Neon project `helm` (`mute-band-45994041`), branch `main` (`br-purple-math-biol1pnu`) | migration `20261125061943_ux2_prefs_activity` recorded 29 Nov 2026, 11:15:28 IST | Checksum `892c1062a3c730a48ce8ad7b20ceee7a7f6cae71678d4450752befbcdf4544db` (matches the preview branch). Adds `UserPreference`, `ActivityMark`, and `PulseEvent.acknowledgedAt`. Applied through the Neon SQL API because this box cannot reach Postgres directly. |

Public visitors use **SIMULATED** accounts (or their own demo keys). The owner's Binance/Bybit demo keys are **not** stored on the hosted Vercel or Render services. Vercel production/preview/development env vars contain only `NEXT_PUBLIC_HELM_API` (the public API URL). `HELM_LIVE_TRADING=false`. Spoken commands on the free hosted API fall back to typed input or a labelled TEST STT. A GitHub Actions cron pings `/health` every 10 minutes so the free Render service does not sleep.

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
