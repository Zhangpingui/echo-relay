FROM node:24-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY bridges/wecom-local-bridge/package.json bridges/wecom-local-bridge/
COPY bridges/wechat-isolated-bridge/package.json bridges/wechat-isolated-bridge/
RUN npm ci --no-audit --no-fund

COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web
COPY bridges ./bridges
RUN npm run build && npm prune --omit=dev --no-audit --no-fund && rm -rf apps/web/.next/cache

FROM node:24-slim AS runtime-base
# The optional work dashboard reads local Git metadata for authorized projects.
# Keep the same dependency available in the test and deployment images.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM runtime-base AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
    HOST=0.0.0.0 PORT=4100 WEB_HOST=0.0.0.0 WEB_PORT=3100 \
    ECHORELAY_DB_PATH=/app/data/agent_relay.db ECHORELAY_SKIP_DOTENV=true
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/agent-runtime/package.json ./packages/agent-runtime/
COPY --from=builder /app/packages/agent-runtime/dist ./packages/agent-runtime/dist
COPY --from=builder /app/apps/server/package.json ./apps/server/
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/web/package.json /app/apps/web/next.config.mjs ./apps/web/
COPY --from=builder --chown=node:node /app/apps/web/.next ./apps/web/.next
COPY scripts/start-prod.mjs scripts/launch.mjs ./scripts/
RUN mkdir -m 0700 /app/data && chown node:node /app/data
USER node
EXPOSE 4100 3100
HEALTHCHECK --interval=20s --timeout=6s --start-period=30s --retries=3 \
  CMD node -e "Promise.all(['http://127.0.0.1:'+process.env.PORT+'/api/v1/health','http://127.0.0.1:'+process.env.WEB_PORT+'/'].map(u=>fetch(u))).then(r=>process.exit(r.every(x=>x.ok)?0:1),()=>process.exit(1))"
CMD ["node", "scripts/start-prod.mjs"]
