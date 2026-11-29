# UX 2.0 preview deployments (free tiers; production untouched)

| Piece | Where | Notes |
|---|---|---|
| Companion (Vercel **preview**, target = preview) | https://helm-git-feature-helm-ux-v2-rishu4436s-projects.vercel.app (latest deployment `dpl_9Zhv6asXEc5Ta2brcQVhd58BLVmD` at 7a6eb92, https://helm-98igi0fcq-rishu4436s-projects.vercel.app) | Built from `feature/helm-ux-v2`. Preview builds call only the preview API (`apps/companion/lib/api.ts`, `NEXT_PUBLIC_VERCEL_ENV === 'preview'`). Production alias helm-silk-rho.vercel.app unchanged. |
| API (Render **free** web service `helm-api-ux2-preview`) | https://helm-api-ux2-preview.onrender.com | Auto-deploys from `feature/helm-ux-v2`; runs `prisma migrate deploy` on start; `HELM_LIVE_TRADING=false`; own credential key and session secret; CORS = the preview companion only. Production `helm-api` (main) unchanged. Free tier sleeps when idle (first request ≈ 30–60 s). |
| Database (Neon branch `ux-v2-preview`, `br-fancy-rice-bilij98v`) | project `mute-band-45994041` | Branched from production data at creation (copy-on-write); writes stay on the branch. Production branch unchanged. |
| G2 package | `apps/glasses/helm-ux2-preview.ehpk` (preview API whitelisted) and `apps/glasses/helm.ehpk` (local API) — v0.2.0 | sha256 in `evidence/ux-v2/ehpk/SHA256SUMS.txt` (packages are git-ignored) |

Smoke results: `hosted-smoke.spec.ts` 3/3 passed against the preview (`playwright-report.json`), API smoke `api-smoke.json` 11/11 PASS.
Automated (no human participants).

Note (29 Nov, 10:45 IST): after ~30 min idle the free preview API did not wake (requests timed out for > 2 min, no logs); a manual redeploy at a184e10 fixed it and the smoke passed again (3/3 + 11/11). Before a recording or a judge visit, open `/health` and wait for `"db":"ok"`; if it does not answer within ~90 s, redeploy the preview service.
