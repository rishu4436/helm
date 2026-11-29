# HELM API + agent worker image (same image, different command).
#   API:    docker run … helm            (default: pnpm --filter @helm/api start)
#   Worker: docker run … helm pnpm --filter @helm/api worker
# Secrets (DATABASE_URL, HELM_CREDENTIAL_KEY, HELM_SESSION_SECRET) are passed at runtime, never baked in.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/* \
 && corepack enable && corepack prepare pnpm@10.34.6 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@helm/api..." && pnpm --filter @helm/api db:generate
ENV NODE_ENV=production HELM_LIVE_TRADING=false HOST=0.0.0.0 PORT=4000
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["pnpm", "--filter", "@helm/api", "start"]
