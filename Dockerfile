# Multi-stage self-hosted image for EchoRelay (Node 24 + native node:sqlite)
FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY bridges/wecom-local-bridge/package.json bridges/wecom-local-bridge/
COPY bridges/wechat-isolated-bridge/package.json bridges/wechat-isolated-bridge/

RUN npm ci

COPY packages ./packages
COPY apps ./apps
COPY bridges ./bridges
COPY scripts ./scripts

ARG NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:4100
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL}

RUN npm run build

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4100
ENV WEB_HOST=0.0.0.0
ENV WEB_PORT=3100
ENV ECHORELAY_DB_PATH=/app/data/agent_relay.db

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/web/package.json ./apps/web/package.json
COPY --from=builder /app/apps/web/scripts ./apps/web/scripts
COPY --from=builder /app/apps/web/.next ./apps/web/.next
COPY --from=builder /app/apps/web/next.config.mjs ./apps/web/next.config.mjs
COPY --from=builder /app/bridges ./bridges
COPY --from=builder /app/scripts ./scripts

RUN mkdir -p /app/data

EXPOSE 4100 3100

CMD ["node", "scripts/start-prod.mjs"]
