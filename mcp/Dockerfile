# syntax=docker/dockerfile:1

# Janosik MCP Streamable HTTP gateway (TASK-200.8).
#
# A separate process/container from the API: many MCP clients share one Node
# process, each session carrying its own personal API key. Build from the
# repository root because `@janosik/shared` is a workspace package:
#
#   docker build -f mcp/Dockerfile -t janosik-mcp .
#   docker run --rm -p 8080:8080 -e JANOSIK_URL=http://host.docker.internal:3000 janosik-mcp

# ---------------------------------------------------------------- build ----
FROM node:24-bookworm-slim AS node-base
FROM node-base AS build
WORKDIR /app

# Manifests first, so the dependency layer stays cached while source changes.
COPY package.json package-lock.json ./
COPY shared/package.json shared/package.json
COPY sdk/package.json sdk/package.json
COPY brand/package.json brand/package.json
COPY ui/package.json ui/package.json
COPY backend/package.json backend/package.json
COPY e2e/package.json e2e/package.json
COPY video/package.json video/package.json
COPY mcp/package.json mcp/package.json
RUN npm ci --workspace @janosik/mcp --include-workspace-root \
      --ignore-scripts --no-audit --no-fund

COPY shared ./shared
COPY mcp ./mcp
# The image needs only one self-contained file: bundling the SDK and Zod
# avoids shipping the workspace dependency tree (the unpruned runtime was
# ~571 MB; this keeps the image a Node base plus ~1.5 MB).
RUN npm run build:http-bundle -w mcp

# -------------------------------------------------------------- runtime ----
FROM debian:bookworm-slim AS runtime
ENV NODE_ENV=production
# Bound V8's old space; the gateway holds many sessions in one process.
# Raise it or use several replicas for very large swarms.
ENV NODE_OPTIONS=--max-old-space-size=1024
# Outbound HTTPS to the Janosik API needs the system CA bundle.
# Confined file access is opt-in and uses the Python standard library.
# Keep the Node ABI and uid/gid of the build image without shipping npm or Yarn.
RUN apt-get -o APT::Update::Error-Mode=any update \
  && DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends upgrade \
  && apt-get install -y --no-install-recommends libstdc++6 ca-certificates python3 \
  && python3 -I -B -c "import ctypes, errno, os, stat, sys" \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --create-home --shell /bin/bash node
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
COPY --from=node-base /usr/local/LICENSE /usr/local/LICENSE
WORKDIR /app

# `readVersion()` reads ../package.json relative to dist-http/http.js.
COPY mcp/package.json ./mcp/package.json
COPY --from=build /app/mcp/dist-http/http.js ./mcp/dist-http/http.js

RUN chmod 0644 ./mcp/package.json ./mcp/dist-http/http.js
USER node
ENV JANOSIK_MCP_HTTP_HOST=0.0.0.0
ENV JANOSIK_MCP_HTTP_PORT=8080
EXPOSE 8080

ARG GIT_COMMIT=
ARG APP_VERSION=dev
LABEL org.opencontainers.image.title="Janosik MCP gateway" \
      org.opencontainers.image.description="Shared MCP Streamable HTTP gateway for Janosik; one process serves many agent sessions." \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.source="https://github.com/VitalyTolstik/janosik" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"

# Liveness and upstream readiness are separate endpoints; the container is
# healthy only when the API it proxies to can also serve.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.JANOSIK_MCP_HTTP_PORT||8080)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/mcp/dist-http/http.js"]
