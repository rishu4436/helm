# Hosted preview e2e — 29 Nov 2026 13:45 IST
Companion: https://helm-git-feature-helm-agents-rishu4436s-projects.vercel.app (Vercel dpl_7oDAiceHLRX4HAK6McXwEo2bFgxH, commit f7a1552)
API: https://helm-api-agents-preview.onrender.com (Render dep-dc5tsph7lnhs73db7n10, commit 35880f3), inline worker, /health/worker HEALTHY
- agents-hosted.spec.ts 2/2 PASS (server-side agent → opportunity → fresh preview → explicit confirm → SIMULATED receipt; wizard → Sentinel → worker evaluates)
- ai.spec.ts structured path 1/1 PASS (no AI connected; prepared order requires explicit confirm; agent draft → approve; safety refusal); BYOK-Ollama test skipped on hosted by design (local endpoints blocked on public servers)
- replay.spec.ts 1/1 PASS (Try HELM Basic: landing → guest → replay → proposal → confirm in replay sandbox → history)
- Re-run 14:28 IST against companion f7a1552 / API 35880f3 (API code unchanged since): 4/4 PASS
