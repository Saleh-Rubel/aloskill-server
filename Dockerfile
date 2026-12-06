# syntax=docker/dockerfile:1.7
# Multi-stage image for the Aloskill API, email worker and video worker.
# Built in GitHub Actions and pulled by Coolify, so the VPS never runs npm install.

ARG NODE_VERSION=24

# ---- deps: full install (dev deps needed for tsc) ----------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
ENV HUSKY=0
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
# prisma.config.ts needs DATABASE_URL to load; a dummy value is enough for
# `prisma generate` (postinstall). It never reaches the runtime image.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    DATABASE_URL="postgresql://build:build@localhost:5432/build" \
    npm ci --no-audit --no-fund

# ---- build: compile TypeScript ------------------------------------------------
FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- prod-deps: runtime dependencies only --------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
WORKDIR /app
ENV HUSKY=0
COPY package.json package-lock.json ./
# --ignore-scripts skips husky and `prisma generate`: the generated client is
# compiled into dist/ already.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- runtime ------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
# openssl: Prisma schema engine (migrate deploy). tini: signal handling / zombie reaping.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    PORT=5000 \
    VIDEO_TEMP_DIR=/app/private-video-uploads

COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node package.json prisma.config.ts ./
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node --chmod=755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh

# The winston logger writes to <cwd>/src/logs (see src/utils/logger.ts).
RUN mkdir -p /app/src/logs /app/private-video-uploads \
 && chown -R node:node /app/src /app/private-video-uploads

USER node
EXPOSE 5000

# Coolify uses this to decide when the new container is ready.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}
LABEL org.opencontainers.image.revision=${GIT_SHA}

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
# all = API + email worker + video worker (same as `npm start`).
# Use `api`, `worker` or `video-worker` to run one process per container.
CMD ["all"]
