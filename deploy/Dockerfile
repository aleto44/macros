# syntax=docker/dockerfile:1
# Macros' image (docs/deployment.md). Built on laptop-server from the commit on main it deploys.

# 0. The server's own packages only. Cached until package-lock.json changes, so deploys never have
#    to delete the build tools (`npm prune` took ~40 s of every deploy on this disk).
FROM node:24-bookworm-slim AS deps
WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 1. Build the PWA. `npm run build` type-checks first, so a commit that doesn't compile never deploys.
FROM node:24-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Which frontend this is (a hash of what it's built from), for /api/version.
ARG MACROS_UI=dev
ENV VITE_UI_VERSION=$MACROS_UI
RUN npm run build && npm test

# 2. The runtime: Node runs the TypeScript server directly. Runs as uid 1000 (`node`, alex on the
#    host), so the data on the host stays alex's.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data \
    && printf '#!/bin/sh\nexec node /app/src/server/main.ts "$@"\n' >/usr/local/bin/macros \
    && chmod 755 /usr/local/bin/macros
WORKDIR /app
COPY --from=build /build/package.json ./
COPY --from=deps /deps/node_modules ./node_modules
COPY --from=build /build/src ./src
COPY --from=build /build/dist ./web
USER node
# Claude Code for AI entries (`claude -p`). It signs in with CLAUDE_CODE_OAUTH_TOKEN from the
# server's shared token file (docker-compose.yml); its own config is throwaway.
RUN curl -fsSL https://claude.ai/install.sh | bash
ENV PATH=/home/node/.local/bin:$PATH CLAUDE_BIN=/home/node/.local/bin/claude DISABLE_AUTOUPDATER=1     MACROS_DATA=/data NODE_ENV=production
EXPOSE 8775
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS -o /dev/null http://127.0.0.1:8775/api/ping || exit 1
CMD ["macros", "serve", "--port", "8775", "--web", "/app/web"]
