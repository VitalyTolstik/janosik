# syntax=docker/dockerfile:1

# Janosik — single-image self-host build (TASK-38b).
#
# One image serves the whole app: the API under /api/v1 and the built SPA
# (env STATIC_DIR). A self-hoster needs no separate nginx — `docker compose
# up -d` on a clean machine is the whole install.
#
# Build:  docker build -t janosik .
# Run:    see docker-compose.yml (app + postgres + redis).

# ---------------------------------------------------------------- build ----
FROM node:24-bookworm-slim AS node-base
FROM node-base AS dependencies
WORKDIR /app

# openssl must be present when `prisma generate` runs, so the generated query
# engine targets this distro's openssl (3.0). Without it Prisma falls back to
# an openssl-1.1 target and the runtime image fails to load the engine.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*

# Manifests first, so the dependency layer is cached across source edits.
COPY package.json package-lock.json ./
COPY shared/package.json shared/package.json
COPY sdk/package.json sdk/package.json
COPY brand/package.json brand/package.json
COPY ui/package.json ui/package.json
COPY backend/package.json backend/package.json
COPY e2e/package.json e2e/package.json
RUN npm ci

# The artifacts depend on separate source trees. BuildKit can compile them
# together, and a change to one workspace leaves the others cached.
FROM dependencies AS backend-build
COPY shared/ ./shared/
COPY sdk/src/ ./sdk/src/
# The backend's shared-source symlink resolves inside this stage.
COPY backend/ ./backend/
RUN npm run build -w backend

FROM dependencies AS ui-build
COPY shared/ ./shared/
COPY brand/ ./brand/
COPY ui/ ./ui/
# Stamped into the SPA's version.json when supplied by the release build.
ARG GIT_COMMIT=
RUN UI_BASE=/app/ npm run build -w ui

# Prune outside the final image so the discarded development dependencies
# never become a distributed image layer. Carry the generated Prisma client.
FROM dependencies AS runtime-dependencies
COPY --from=backend-build /app/node_modules/.prisma ./node_modules/.prisma
# Ship Debian's FFmpeg instead of the binary fetched by the npm installer.
RUN npm prune --omit=dev \
  && rm -f node_modules/ffmpeg-static/ffmpeg \
      node_modules/ffmpeg-static/ffmpeg.LICENSE \
      node_modules/ffmpeg-static/ffmpeg.README \
  && mkdir -p backend/node_modules

# -------------------------------------------------------------- runtime ----
FROM debian:bookworm-slim AS runtime
ENV NODE_ENV=production
# Bound the V8 old-space heap (TASK-140): a live-stream surge then triggers GC
# instead of the container being OOM-killed (which drops *every* connection at
# once). Overridable at run time with `NODE_OPTIONS` in `.env`.
ENV NODE_OPTIONS=--max-old-space-size=1024
# Prisma needs openssl at runtime; ca-certificates for outbound TLS (SMTP,
# OAuth). Install FFmpeg from Debian for both target architectures.
# Keep the Node ABI and uid/gid of the build image without shipping npm or Yarn.
RUN apt-get -o APT::Update::Error-Mode=any update \
  && DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends upgrade \
  && apt-get install -y --no-install-recommends libstdc++6 openssl ca-certificates ffmpeg \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --create-home --shell /bin/bash node
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
COPY --from=node-base /usr/local/LICENSE /usr/local/LICENSE

WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json shared/package.json
COPY sdk/package.json sdk/package.json
COPY brand/package.json brand/package.json
COPY ui/package.json ui/package.json
COPY backend/package.json backend/package.json
COPY e2e/package.json e2e/package.json
COPY --from=runtime-dependencies /app/node_modules ./node_modules
COPY --from=runtime-dependencies /app/backend/node_modules ./backend/node_modules

COPY --from=backend-build /app/backend/dist ./backend/dist
COPY --from=backend-build /app/backend/prisma ./backend/prisma
# The master-account CLI (create/list/re-key an admin) — the only way to make
# a master, run in the container: `docker compose exec app node /app/backend/scripts/admin-cli.cjs …`.
COPY --from=backend-build /app/backend/scripts ./backend/scripts
# The self-hosted application lives under `/app/`.
COPY --from=ui-build /app/ui/dist ./public
COPY deploy/errors ./deploy/errors
COPY shared/src/journal-http.json shared/src/journal-facts.json ./shared/src/
COPY log-journal/auth.mjs log-journal/store.mjs log-journal/server.mjs log-journal/boot.mjs log-journal/proxy.mjs ./log-journal/
COPY docker-entrypoint.sh ./docker-entrypoint.sh
# Preserve read access for the unprivileged runtime even from a mode-0600 checkout.
RUN chmod 0755 ./docker-entrypoint.sh \
  && chmod -R a+rX ./public ./deploy ./log-journal ./shared ./backend/prisma ./backend/scripts ./backend/dist \
  && chmod 0644 ./package*.json ./*/package.json \
  && mkdir -p /data/uploads /data/journal \
  && install -d -o node -g node -m 0700 /data/journal \
      /data/journal-auth/write /data/journal-auth/mcp \
      /data/journal-auth/read /data/journal-auth/manage \
  && touch /data/journal-auth/write/.keep /data/journal-auth/mcp/.keep \
      /data/journal-auth/read/.keep /data/journal-auth/manage/.keep \
  && chown node:node /data/uploads /data/journal

# Serve the built SPA from the API process; store blobs on a volume.
ENV FFMPEG_BIN=/usr/bin/ffmpeg
ENV STATIC_DIR=/app/public
ENV UI_BASE=/app/
ENV UPLOAD_DIR=/data/uploads

# The build commit, surfaced by the observability panel (deploy.commit).
ARG GIT_COMMIT=
ENV GIT_COMMIT=${GIT_COMMIT}

# Release version baked into the image metadata. CI passes the product
# version from package.json; a local build without the argument stays `dev`.
ARG APP_VERSION=dev
LABEL org.opencontainers.image.title="Janosik" \
      org.opencontainers.image.description="Self-hosted Kanban board with realtime collaboration, an agent API and MCP." \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.source="https://github.com/VitalyTolstik/janosik" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"

# Verify the API dependencies and the SPA directly.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "const p=process.env.PORT||3000;Promise.all(['/api/v1/health/ready','/app/'].map(u=>fetch('http://127.0.0.1:'+p+u,{redirect:'manual'}))).then(rs=>process.exit(rs.every(r=>r.status===200)?0:1)).catch(()=>process.exit(1))"

WORKDIR /app/backend
EXPOSE 3000
# TASK-200.12: `docker compose` and orchestrators send SIGTERM for a graceful
# stop. Nest's shutdown hooks close listeners and background work; open SSE
# streams reconnect through the proxy with `?since=` (see
# docker-compose.scale.yml for the stop_grace_period).
STOPSIGNAL SIGTERM

# Migrations run on boot, then the API starts (see docker-entrypoint.sh). The
# entrypoint starts as root only to fix the uploads volume's owner, then drops
# to the unprivileged `node` user for everything it runs. Set
# MIGRATE_ON_BOOT=false when a one-shot `migrate` service owns the schema
# (the scaled Compose overlay does this).
ENTRYPOINT ["/app/docker-entrypoint.sh"]
