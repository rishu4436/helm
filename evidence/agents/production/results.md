# HELM Agents — production go-live smoke (29 Nov 2026, IST)

- Neon `main` (br-purple-math-biol1pnu): migrations `helm_agents` + `helm_intelligence` applied ~14:30 IST, before the API deploy (schema parity with agents preview: 479 columns, 101 indexes, 46 FKs).
- `main` fast-forwarded to `6d5f4d9` at 14:31:52 IST.
- Render `helm-api`: deploy `dep-dc5ukb4o3iic73djd5jg` live 14:34:21 IST (HELM_AGENT_WORKER=inline, HELM_ADMIN_TOKEN set, HELM_KEEPALIVE_URL = prod base URL).
- Vercel `helm` production: `dpl_DqpzBxFd3r4tFZdupzpeBLwaUMhe` READY 14:33:58 IST, aliased to helm-silk-rho.vercel.app; client bundle references only `helm-api-v8lu.onrender.com`.

| Check | Result |
|---|---|
| /health status ok, db ok, liveTrading false | PASS |
| /v1/agents/worker/health HEALTHY (1 inline worker) | PASS |
| Admin kill-switch: no/wrong token → 404, correct token → 200 (no-op off) | PASS |
| API smoke `scripts/prod-smoke.ts` (api-smoke.json) | 13/13 PASS |
| Agent acceptance, guest + Binance SIMULATED (acceptance-run.json): create → activate refused w/o approval → activate → worker proposal → fresh preview ALLOW → explicit confirm FILLED (simulated) → replay-safe → linked EXECUTED → pause → flatten → archive | PASS |
| Playwright hosted-smoke (3) + agents-hosted (2) | 5/5 PASS |
| Playwright Try HELM Basic replay | PASS (first attempt hit the guest rate limit 5/10 min per IP from my own smoke traffic; re-run after the window PASS) |
| Playwright Ask HELM structured path (ai.spec) | PASS (Ollama BYOK test skipped: local-only) |
| Playwright OKX connect form: Demo API key / secret / passphrase fields, no region block, Add OKX (SIMULATED) | PASS (no OKX login, no keys submitted) |
