# Companion (Next.js). Build context = repo root:  docker build -f apps/companion/Dockerfile .
# Only NEXT_PUBLIC_HELM_API is needed; never put service credentials in frontend env vars.
FROM node:22-bookworm-slim
RUN corepack enable && corepack prepare pnpm@10.34.6 --activate
WORKDIR /app
COPY . .
ARG NEXT_PUBLIC_HELM_API=http://localhost:4000
ENV NEXT_PUBLIC_HELM_API=$NEXT_PUBLIC_HELM_API NODE_ENV=production
RUN pnpm install --frozen-lockfile --filter "@helm/companion..." && pnpm --filter @helm/companion build
USER node
EXPOSE 3000
CMD ["pnpm", "--filter", "@helm/companion", "start"]
