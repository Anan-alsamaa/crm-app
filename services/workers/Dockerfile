# Multi-stage build for @yiji/workers.
# Build from the monorepo ROOT:  docker build -f services/workers/Dockerfile -t yiji/workers .
#
# Stages:
#   base       — node:20-alpine + corepack (pnpm) + tini (PID 1 / signal forwarding)
#   prod-deps  — production-only dependency tree (no typescript/@types/mocks).
#                tsx stays because it is the runtime (transpiles TS on the fly;
#                deliberately NOT bundled so OTel auto-instrumentation keeps working).
#   runner     — minimal final image: prod node_modules + source, non-root.
FROM node:20-alpine AS base
# OS SECURITY REFRESH (Dec 2026): node:20-alpine stopped receiving rebuilds in
# April, and the build cache kept those April OS packages in every release.
# `apk upgrade` pulls the current Alpine 3.23 patch builds (openssl, zlib,
# musl, busybox...) from the same 3.23 repositories. It does not touch Node
# (installed from a tarball, not apk) or any npm package. Bump OS_REFRESH to
# force the next refresh past the cache.
ARG OS_REFRESH=2026-12-08
RUN echo "os-refresh ${OS_REFRESH}" && apk upgrade --no-cache \n    && corepack enable && apk add --no-cache tini
WORKDIR /app

# ---- production dependencies (cached on manifests + lockfile) ----
FROM base AS prod-deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/shared-config/package.json ./packages/shared-config/
COPY packages/shared-types/package.json ./packages/shared-types/
COPY services/workers/package.json ./services/workers/
RUN pnpm install --frozen-lockfile --prod --filter @yiji/workers...

# ---- runner ----
FROM base AS runner
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/services/workers/node_modules ./services/workers/node_modules
COPY packages/shared-config ./packages/shared-config
COPY packages/shared-types ./packages/shared-types
# The shared packages import zod (etc.); bring their node_modules (pnpm symlinks
# into the copied root .pnpm store) or the service can't resolve those deps at
# runtime (ERR_MODULE_NOT_FOUND: zod).
COPY --from=prod-deps /app/packages/shared-config/node_modules ./packages/shared-config/node_modules
COPY --from=prod-deps /app/packages/shared-types/node_modules ./packages/shared-types/node_modules
COPY tsconfig.base.json ./
COPY services/workers ./services/workers

WORKDIR /app/services/workers
USER node
# 8090 = Fastify health/ready/metrics (HEALTH_PORT). No public traffic port.
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8090/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node_modules/.bin/tsx", "src/index.ts"]
