# Self-hosting Janosik

Janosik ships as a single container image that serves **both** the API and the
built frontend on one origin — no separate web server to wire up, no proxy
config for realtime. This guide covers a local trial, a production install with
HTTPS, day-2 operations (upgrades, backups) and troubleshooting.

> Short version is in the [README](../README.md#self-hosting-with-docker-production);
> this is the full one.

---

## What you get

This guide describes the Compose file in this checkout. The installer uses
the latest stable release. In the installation directory, run
`docker compose config --services`. Use the installed tag's guide for routine
maintenance. If the running stack has no `log-journal`, follow the
[upgrade from a stack without a journal](./runbooks.md#upgrading-an-installation-without-a-journal).
**Before starting the 1.0 API**, stop all writers, verify a restorable backup
and [reserve board prefixes](./runbooks.md#board-key-migration) for existing
boards without keys. Use the target Compose file with the matching images.
Check that the `app` service passes `DOCS_BASE_URL` before setting an external help URL.

`docker compose up -d` starts four containers by default. The optional MCP
gateway is enabled with `--profile mcp`:

| Service | Image | Role |
| --- | --- | --- |
| `app` | `ghcr.io/vitalytolstik/janosik` | The whole application: NestJS API under `/api/v1`, the built SPA, the master panel at `/app/admin`, background jobs. Serves on port `3000`. |
| `mcp` (profile `mcp`) | `ghcr.io/vitalytolstik/janosik-mcp` | Shared MCP Streamable HTTP gateway for many agents. Serves `/mcp` on port `8080`, plus `/health` and `/ready`. |
| `log-journal` | `ghcr.io/vitalytolstik/janosik` | Private collector for API and MCP logs. |
| `postgres` | `postgres:16-alpine` | The database (boards, users, command log, audit). |
| `redis` | `redis:7-alpine` | Job queues (mail, video transcoding, maintenance, exports). |

`postgres` and `redis` are **not** published to the host. The app port is
published by default; the optional gateway publishes `127.0.0.1:8080` only.
On boot the `app` container applies database migrations, then starts the API.

This is the complete install for one host. To run 2–4 API replicas behind the
bundled nginx/Caddy proxy, see the scaling section below.

---

The application runs in a browser and requires a running server. Docker is
available on Linux, macOS (Intel and Apple Silicon), and Windows with Docker
Desktop and WSL2. The registry provides Linux `amd64` and `arm64` images;
GitHub release archives contain source code, not installers. There are no
standalone `.exe` or `.dmg` installers.

## Prerequisites

- A host with **Docker Engine 24+** and the **Docker Compose v2** plugin.
  (Installing Docker on your own macOS / Windows 11 / Linux machine —
  including WSL2 on Windows — is covered in
  [INSTALL-BY-OS.md](./INSTALL-BY-OS.md).)
- Port **3000** reachable (for the LAN trial), or **80/443** if you put a
  reverse proxy in front (recommended for production).
- A domain name for HTTPS (optional for a trial, required for real use).

Check your host:

```bash
docker --version
docker compose version
```

---

## 1. Trial on a LAN / localhost (plain HTTP)

Use this for a local trial. Do not expose this HTTP setup to the internet.

For a localhost-only trial on Linux, macOS, or WSL with Docker, Compose, curl
and OpenSSL installed, the installer generates the secrets and starts the stack:

```bash
curl -fsSLO https://raw.githubusercontent.com/VitalyTolstik/janosik/main/install.sh && bash install.sh
```

Open `http://localhost:3210/app/`. The installer creates `janosik/.env` and
`janosik/docker-compose.yml` and refuses to overwrite either file. Set
`JANOSIK_INSTALL_DIR` or `JANOSIK_INSTALL_PORT` before invoking it to choose
another directory or port. If startup fails, fix the reported error and run
`docker compose up -d` from that directory. The installer pins the image and
Compose file to the latest stable GitHub release. A published release and its
public image are required. If the download fails before either file exists,
run the installer again in the same parent directory. If an image pull
fails, keep both files. From the installation directory check
`docker compose config --images` against `JANOSIK_TAG`, fix registry access
and retry `docker compose up -d --wait`. Clear conflicting shell overrides
before using Compose. Verify the running tags with `docker compose images`.

To rehearse a release candidate, use the manual steps below in a fresh
directory with the exact published prerelease tag in `RELEASE`. Verify both
images exist for that tag before starting. Never use `latest` for a rehearsal.

For a LAN trial or manual setup, choose a published tag from
[GitHub Releases](https://github.com/VitalyTolstik/janosik/releases).
Run `export RELEASE='TAG'` with that tag in place of `TAG`. Use the same
tag for the image, Compose file and environment template.

```bash
: "${RELEASE:?Set RELEASE to a published tag}"
set -e
umask 077
mkdir janosik
cd janosik
curl -fsSLo docker-compose.yml "https://raw.githubusercontent.com/VitalyTolstik/janosik/$RELEASE/docker-compose.yml"
curl -fsSLo .env "https://raw.githubusercontent.com/VitalyTolstik/janosik/$RELEASE/.env.example"
printf '\nJANOSIK_TAG=%s\n' "$RELEASE" >> .env
```

Edit `.env`:

- `JWT_SECRET` — generate one: `openssl rand -hex 32`
- `POSTGRES_PASSWORD` — run `openssl rand -hex 32` again for a separate, URL-safe password
- `APP_BIND_ADDRESS=<host-ip>` and `PUBLIC_ORIGIN=http://<host-ip>:3000` for a trusted LAN. For local access only, use `APP_BIND_ADDRESS=127.0.0.1` and `PUBLIC_ORIGIN=http://localhost:3000`.
- set `COOKIE_SECURE=false` for this plain-HTTP trial (the safe default is
  `true`; over HTTP the app refuses to boot rather than drop the cookie)

```bash
docker compose up -d
```

Open `http://<host-ip>:3000/app/`. Because this is plain HTTP, the app logs a loud
warning about `COOKIE_SECURE=false` — that is expected here.

---

## 2. Production with a domain and HTTPS

The difference from the trial is: you stop publishing the app directly and let
a TLS-terminating proxy forward to `localhost:3000`.

### 2.1 Configure `.env`

```
JWT_SECRET=<openssl rand -hex 32>
POSTGRES_USER=janosik
POSTGRES_PASSWORD=<run openssl rand -hex 32 again>
POSTGRES_DB=janosik
PUBLIC_ORIGIN=https://kanban.example.com
COOKIE_SECURE=true
TRUST_PROXY=1
APP_BIND_ADDRESS=127.0.0.1
ALLOW_REGISTRATION=true
```

`PUBLIC_ORIGIN` must match the origin users actually open. It builds OAuth
callback URLs and drives the secure-cookie check. Omit the `/app/` suffix.
Keep this origin unchanged when publishing documentation elsewhere.
If converting an installer-created trial, retain its existing secrets and
`COMPOSE_PROJECT_NAME`. It uses `PORT=3210`; either change `PORT` to `3000`
for the proxy examples below or point the proxy to `127.0.0.1:3210`.

### 2.2 Start the stack

```bash
docker compose up -d
```

With `APP_BIND_ADDRESS=127.0.0.1`, the app is reachable only from the host.
Without it, Compose publishes the port on all host interfaces.

### 2.3 Put TLS in front

**Caddy** — provisions a Let's Encrypt certificate automatically:

```caddyfile
# /etc/caddy/Caddyfile
kanban.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl reload caddy
```

**nginx** — terminate TLS and proxy everything to the app. The API sends
`X-Accel-Buffering: no`, but realtime still has one proxy requirement: turn
buffering off and set `proxy_read_timeout` above the 60 s PAT keep-alive
(`3600s` is safe). No other tuning is needed:

```nginx
server {
    listen 443 ssl;
    server_name kanban.example.com;

    # ssl_certificate     /etc/letsencrypt/live/kanban.example.com/fullchain.pem;
    # ssl_certificate_key /etc/letsencrypt/live/kanban.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;          # realtime (SSE)
        proxy_read_timeout 3600s;     # keep long-lived streams open; must exceed the 60 s PAT keep-alive
    }
}
```

**Traefik** and others work the same way: forward to `127.0.0.1:3000`, pass
`X-Forwarded-For`/`X-Forwarded-Proto`, and set `TRUST_PROXY=1` so rate limits
and the audit log see the real client IP instead of the proxy's.

### 2.4 Firewall

Only the proxy ports (`80`, `443`) should be open. The app port `3000` and the
database/Redis ports stay internal.

---

## 3. First run: account, registration, master panel

1. **Create a master account.** The CLI creates a separate account for the
   master panel. The first master becomes `OWNER`.

   ```bash
   docker compose exec app node /app/backend/scripts/admin-cli.cjs create --email me@example.com
   # Enter the password twice at the hidden prompt.
   docker compose exec app node /app/backend/scripts/admin-cli.cjs list
   ```

   Sign in at `PUBLIC_ORIGIN/app/admin`. To reset a master's password and revoke
   its sessions, run:

   ```bash
   docker compose exec app node /app/backend/scripts/admin-cli.cjs passwd --email me@example.com
   ```

2. **Create your board account.** With the default Compose settings and no
   SMTP, self-service password registration is unavailable. In the master
   panel, choose **Users → Create user**, then open the user's details and
   choose **Verify email** for an address you control. Sign in to
   `PUBLIC_ORIGIN/app/` with the user's password.

   - For self-service signup, configure SMTP under **Settings → Email service**
     (`/app/admin/settings?tab=email`) and keep registration open. Then use
     **Create account** at `PUBLIC_ORIGIN/app/` and verify your email.
   - The local installer enables `ALLOW_BOOTSTRAP_USER=true` with open
     registration. On an empty database, **Create account** creates and
     verifies one board account without SMTP. Set `ALLOW_BOOTSTRAP_USER=false`
     in `.env` after that account is created.

3. **Close registration for a private instance.** Set
   `ALLOW_REGISTRATION=false` in `.env` and run `docker compose up -d`.
   A value saved under **Settings → Operations → Feature flags → Open registration**
   takes precedence. Check `/api/v1/auth/config` for `allowRegistration: false`.

### Connect an MCP client

MCP runs as a separate local process inside your AI client's environment; the
Compose stack already exposes the API it needs. In Janosik, create a personal
key under **Account → API keys**. On the machine running the client, build MCP
from the same source revision as your server with Node.js 24, `npm ci` and
`npm run build:mcp` at the repository root. Set `args` to the absolute path
to that build as in this example.

```json
{
  "mcpServers": {
    "janosik": {
      "command": "node",
      "args": ["/absolute/path/to/janosik/mcp/dist/index.js"],
      "env": {
        "JANOSIK_URL": "http://localhost:3210",
        "JANOSIK_APP_BASE": "/app",
        "JANOSIK_TOKEN": "jnk_your_personal_key"
      }
    }
  }
}
```

The MCP host needs Node.js and network access to the Janosik URL. If it runs
on another machine or in a container, its `localhost` refers to that machine
or container; use a reachable HTTPS origin instead. Use a separate scoped key
per agent. See [the MCP guide](../mcp/README.md) for client configuration and
optional toolsets.

#### Many agents: shared HTTP gateway

One stdio process per agent costs roughly 100 MB each, so a swarm on one host
should use the optional gateway container instead. It is a separate process
from the API (a gateway crash cannot take down board writes) and serves many
MCP sessions from one Node process:

```bash
docker compose --profile mcp up -d
# MCP endpoint: http://127.0.0.1:8080/mcp (only bound to the host by default)
```

As an alternative to Compose, run these commands from the Janosik source
directory. Use a free port, the instance address reachable from the container
and your browser origin. On Linux, replace `host.docker.internal` with the
host address.

```bash
docker build -f mcp/Dockerfile -t janosik-mcp .
docker run --rm -p 127.0.0.1:8080:8080 --stop-timeout 20 \
  -e JANOSIK_URL=http://host.docker.internal:3000 \
  -e JANOSIK_PUBLIC_ORIGIN=https://boards.example.com \
  -e JANOSIK_APP_BASE=/app janosik-mcp
```

Compose passes the instance's `PUBLIC_ORIGIN` to the gateway as
`JANOSIK_PUBLIC_ORIGIN`. Set it to the browser origin (without `/app`)
so the optional `shares` tools return links like
`https://boards.example.com/app/s/<token>`. The gateway still uses
`JANOSIK_URL=http://app:3000` for API requests, key validation and readiness.
When running separately, set `JANOSIK_PUBLIC_ORIGIN` if the browser and
API origins differ. Otherwise the gateway uses `JANOSIK_URL` for both.

Each client connects to the MCP endpoint with its **own** personal key in an
`Authorization: Bearer jnk_…` header; the gateway never receives a shared
`JANOSIK_TOKEN` (it may be absent; if present it is ignored with a warning).
Admission is local before the API: a global cap, a per-key cap (default
`min(50, MAX_SESSIONS)` sessions), per-IP and per-token initialize buckets,
and a short negative cache
for invalid fingerprints. Only then does the gateway call the API
`/api/v1/auth/me` (invalid keys `401`, API rate limits `429`, outage `503`);
concurrent initializes for one key share one call and a one-shot API
`429`/`503` is retried within a small `Retry-After` bound. The key is then
bound to the MCP session, and a different key on the same session gets `403`.
Configure the MCP client's remote/URL transport with the header, for example:

```json
{
  "mcpServers": {
    "janosik": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer jnk_your_personal_key" }
    }
  }
}
```

For production, terminate TLS in front of port 8080 and set
`JANOSIK_MCP_BIND_ADDRESS=127.0.0.1`. The proxy runs on the host and forwards
to `127.0.0.1:8080`; clients use the public `https://…/mcp` URL, never the
Compose service name or the internal port. Turn proxy buffering off and set a
read timeout above the longest tool call: a successful MCP POST is an SSE
stream and long `janosik_wait_for_work` calls send keepalives, not a JSON
body; gateway errors are JSON. SSE uses `no-cache, no-transform`, while errors
and health use `no-store`. If a browser-based MCP client must call it, list
its origin in `JANOSIK_MCP_HTTP_ALLOWED_ORIGINS`; the default rejects all
browser origins.
Tune `JANOSIK_MCP_HTTP_MAX_SESSIONS` (default 500),
`JANOSIK_MCP_HTTP_MAX_SESSIONS_PER_TOKEN` (default `min(50, MAX_SESSIONS)`;
`0` = unlimited), `JANOSIK_MCP_HTTP_INIT_RATE_LIMIT` (default 600/IP/min) and
`JANOSIK_MCP_HTTP_SESSION_IDLE_MS` (default 5 minutes) in `.env`. A key's
default 10 initialize attempts/min is below its 50-session cap; raise
`JANOSIK_MCP_HTTP_INIT_RATE_LIMIT_PER_TOKEN` if one key must reach its per-key
session cap immediately.
`GET /ready` proves the API is reachable; it does not validate a key.
`GET /health` is liveness and reports `bodyReads.session` /
`bodyReads.initialize` counters. Sessionless and tool bodies use separate
per-IP/per-token budgets with global backstops; a full gate answers `503
body_busy` + `Retry-After`; JSON-RPC batches are rejected. All `503`s carry
`Retry-After`. During drain,
unknown paths still answer `404` and disallowed origins `403`; other MCP
requests get `503 shutting_down`.

For a large first-time swarm, 500 keys inside one minute exceed the API's
default `THROTTLE_LIMIT=300`; raise `THROTTLE_LIMIT`, the gateway's
`JANOSIK_MCP_HTTP_INIT_RATE_LIMIT`, the 4/IP–32 global init body gates, the
64 validation in-flight cap and any proxy/IP limits together, and use
`JANOSIK_MCP_HTTP_TRUST_PROXY=1` behind a trusted proxy.

**Sessions are in-memory.** Restarting the gateway container drops every MCP
session; clients reconnect and initialize again. Multiple replicas need a
session-affine proxy (or clients must accept reconnects), because there is no
shared session store. The Compose service sets `stop_grace_period: 20s`
(above the 10 s drain window), a 2 GB memory limit and 2 CPUs by default;
override with `JANOSIK_MCP_MEM_LIMIT` / `JANOSIK_MCP_CPUS`.

Sessions are independent: each has its own `JanosikClient` and token
fingerprint, and an idle sweeper closes abandoned ones without ever sweeping
an in-flight call or an open SSE stream. The API still enforces the key's
board scope, role, preset and rate limit. Before exposing the gateway, check:
TLS front, `127.0.0.1` bind, explicit origin allowlist, no shared
`JANOSIK_TOKEN`, per-token cap, API `THROTTLE_LIMIT`, proxy body/read limits,
and monitoring for `429`/`initialize_rate_limited`. See
[the MCP guide](../mcp/README.md#shared-streamable-http-gateway) for the full
environment table.

---

## 4. Environment reference

See [`.env.example`](../.env.example) for the installation template.
Compose reads `.env` for interpolation and passes only the settings mapped
in its service definitions. See [cache and Redis settings](#cache-and-redis-settings-in-compose).

| Variable | Default | Notes |
| --- | --- | --- |
| `JWT_SECRET` | — (**required**) | Access-token signing key. Generate it with `openssl rand -hex 32`. Changing it invalidates all current sessions. |
| `DOCS_BASE_URL` | empty | Optional HTTPS root for [published guides](#documentation-links). Changes take effect when the app is recreated. |
| `PUBLIC_ORIGIN` | `http://localhost:3000` | Public URL. Builds OAuth callbacks; must be `https://…` for `COOKIE_SECURE=true`. |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `janosik` / — / `janosik` | Database credentials (created on first `up`). |
| `COOKIE_SECURE` | `true` (compose default) | `Secure` flag on the refresh cookie. Keep `true` behind HTTPS; set `false` only for a plain-HTTP trial. A production install served over HTTP with it unset/`true` **refuses to boot**. |
| `ALLOW_REGISTRATION` | `true` | Allow password sign-up when SMTP or one-time bootstrap is available. Set `false` for a private instance. |
| `ALLOW_BOOTSTRAP_USER` | `false` | One-time bootstrap without SMTP: allows exactly the first account and auto-verifies it. Inert once a user exists; set `false` after setup. The local installer enables it. |
| `TRUST_PROXY` | `0` | Number of trusted proxy hops. Set `1` behind one reverse proxy. `.env.example` leaves it unset so the scale overlay can default to `1`; set `2` when an external TLS proxy also fronts the Compose proxy. |
| `THROTTLE_LIMIT` | `300` | Global requests per minute per principal (user, API key or anonymous IP). Raise it for a large swarm, then size the agent buckets below. |
| `AGENT_SESSION_RATE_LIMIT` | `0` (auto) | Per-agent-session weighted units per minute (a batch costs its command count). `0` = `max(600, THROTTLE_LIMIT)`; pinned values are at least `100`. |
| `AGENT_TOKEN_RATE_LIMIT` | `0` (auto) | Per-API-key agent weighted units per minute. `0` = `max(600, ceil(THROTTLE_LIMIT / 4))`; an explicit token `rateLimitPerMinute` is capped at this share (`min(explicit, derived)`). Pinned values are at least `100`. |
| `BOARD_RATE_LIMIT` | `0` (auto) | Per-board weighted-units safety ceiling shared by every agent on the board. `0` = `max(12000, 2 × THROTTLE_LIMIT)`. Raise it only with measured headroom; token and session buckets provide fairness. Pinned values are at least `100`. |
| `AGENT_COMMAND_QUEUE_MS` | `1500` | A command over the board ceiling waits this long for enough tokens/queue capacity, then answers `503 rate_limited` + `Retry-After`; `X-RateLimit-Queued-Ms` reports the total wait (`0` if the 64-queued-request/32-MiB serialized-JSON cap rejects immediately). Maximum `30000`; `0` answers immediately. |
| `BOARD_READ_CAP` / `BOARD_READ_QUEUE_MAX` | `16` / `256` | Full `GET /boards/:id` builds running at once **per API process** / waiting for a slot. Identical concurrent reads coalesce first, so only distinct board/role/projection/content-coding groups compete. With N replicas the cluster cap is N × this value. The cap may exceed `DB_CONNECTION_LIMIT` (default 10): extra builds wait on the Prisma pool up to `BOARD_READ_WAIT_MS`, then answer `503 board_read_busy`. Set the cap at or below the pool to avoid pool waits. |
| `BOARD_READ_WAIT_MS` / `BOARD_READ_TIMEOUT_MS` | `10000` / `20000` | Maximum semaphore/pool wait / **one shared response deadline** (stamp + wait + build + encode) before `503 board_read_busy`/`board_read_timeout`. The timeout must exceed the wait and be at least `300` ms. Each stage gets only the remaining budget, so a conditional miss cannot take WAIT+TIMEOUT. `WAIT_MS=0` disables semaphore queueing and pool wait, while the conditional stamp and transaction still use the shared deadline. The read transaction gets `timeout` = remaining minus an encode margin and `maxWait=min(WAIT_MS,budget)` when `WAIT_MS>0` (`WAIT_MS=0` => 0), with a transaction slice reserved so `maxWait+timeout` stays within the deadline; P2010/57014, P2024/P2028 become 503, not 500. A query already sent is not cancelled but expires by that budget. |
| `BOARD_READ_RETRY_AFTER_SECONDS` | `2` | `Retry-After` advertised when a full board read is refused. |
| `BOARD_READ_COMPRESS_MIN_BYTES` | `1024` | Bodies below this size stay uncompressed on `GET /boards/:id`; larger ones negotiate gzip/Brotli and always send `Vary: Accept-Encoding`. |
| `PORT` | `3000` | Host port to publish (container always listens on 3000). |
| `JANOSIK_TAG` | `latest` | Image tag matching the selected release. |
| `SMTP_HOST` … `SMTP_PASS` | unset | Outgoing email. Password registration requires email delivery; production logs omit message contents. |
| `PURGE_AFTER_DAYS` | `30` | Retention for the hourly soft-delete sweep and the command log (whole months past the window are dropped; fallback when the panel has no setting). |
| `MAX_BOARDS_PER_USER` | `0` | Server-mode board cap per account; `0` = unlimited (product default). Local/offline mode keeps its 10-board localStorage guard. |
| `AUDIT_RETENTION_DAYS` | `365` | Retention for the master audit trail (separate, longer window). |
| `DB_CONNECTION_LIMIT` | `10` | Prisma pool size per API process. Keep `replicas × this` well under `POSTGRES_MAX_CONNECTIONS`. |
| `REDIS_URL` | empty in Node.js, `redis://redis:6379` in Compose | Shared BullMQ queues, event fan-out, cache invalidation and rate-limit counters. A single Node.js process without Redis uses local queues and counters. An empty value in Compose’s `.env` keeps Redis enabled. |
| `API_REPLICAS` | `3` | Replica count for the `docker-compose.scale.yml` overlay; `--scale app=N` overrides it for one run. |
| `API_CPUS` / `API_MEMORY_LIMIT` | `1.0` / `1536M` | Per-replica CPU and memory ceilings in the scale overlay. The V8 heap (`NODE_OPTIONS`) must stay below the memory limit. |
| `API_NOFILE` | `65536` | Per-replica `ulimits.nofile` (SSE connections and upload file descriptors). |
| `PROXY_CPUS` / `PROXY_MEMORY_LIMIT` | `0.5` / `512M` | Proxy CPU/memory ceilings. Raise to `1.0` / `1G` on 16 vCPU/32 GB. |
| `PROXY_NOFILE` | `131072` | Proxy `ulimits.nofile`; must cover client + upstream SSE connections. |
| `JANOSIK_PROXY_IMAGE` | `nginx:1.27-alpine` | Proxy image in the scale overlay; set `caddy:2-alpine` to use the bundled Caddyfile. |
| `MIGRATE_ON_BOOT` | `true` | Container entrypoint applies `prisma migrate deploy` before the API. The scale overlay sets it to `false` and runs the one-shot `migrate` service instead. |
| `MIGRATE_ONLY` | unset | Internal one-shot mode used by the scale overlay's `migrate` service: apply migrations and exit. |
| `SLOW_QUERY_MS` | `200` | Prisma queries at or above this duration are logged with the request id (`X-Request-Id`). `0` disables it. |
| `NODE_OPTIONS` | `--max-old-space-size=1024` | Node heap ceiling for the API process. Bounds memory so a live-stream surge triggers GC instead of the container OOM-killer. Raise it on a bigger host. |
| `SHARE_AGGREGATE_CACHE_MS` | `2000` | Live-share aggregate cache window. Each process stores up to 64 board aggregates by count and evicts the least recently used at capacity. Memory depends on board size. A changed board `seq` invalidates the entry. `0` disables storage. Up to 64 distinct rebuilds can run concurrently per process. A new rebuild at capacity returns `503`. |
| `ADMIN_METRICS_CACHE_MS` | `5000` | Master `/api/v1/admin/metrics` cache window (dropped on any moderation action). `0` disables. |
| `AUTH_CACHE_TTL_MS` | `15000` | PAT-by-sha256 resolution cache. Writes/SSE bypass it; revoke/pause invalidate it through the realtime bus. Keep it in the 10–30 s band; `0` disables. Bounded by `AUTH_CACHE_MAX_ENTRIES` (`5000`). |
| `MEMBERSHIP_CACHE_TTL_MS` | `30000` | `(user, board)` membership cache for reads and the SSE keep-alive. Writes/SSE bypass it; role/removal events invalidate it. `0` disables. Bounded by `MEMBERSHIP_CACHE_MAX_ENTRIES` (`10000`). |
| `FEATURE_FLAG_CACHE_MS` | `30000` | Raw feature-flag row cache; a flag update invalidates it on every node. `0` disables. Bounded by `FEATURE_FLAG_CACHE_MAX_ENTRIES` (`64`). |
| `BOARD_AGGREGATE_CACHE_ENTRIES` / `BOARD_AGGREGATE_CACHE_BYTES` | `32` / `33554432` (32 MiB) | Per-process full-board aggregate cache for commands, plans, approvals and full-board reads via `GET /boards/:id`. One entry per board, valid only at the exact `Board.aggregateRevision`; no Redis is involved and a stale copy is never served. LRU by entries and by approximate UTF-8 JSON size (+256 B per entry), so the upper bound is about 32 MiB of board JSON per API replica plus one deep clone per in-flight read/command. A store pays one `JSON.stringify` + `structuredClone`; a hit returns a clone. The cache is warmed by a committed command batch and by a miss made inside a REPEATABLE READ snapshot (the full-board read and plan/approval loaders); an ordinary read miss does not fill it. That is 96 MiB across the default three-replica scale overlay; leave headroom under `API_MEMORY_LIMIT`/`NODE_OPTIONS` for streams and request bodies. A single board larger than the byte budget is simply not cached. `0` in either knob disables the cache and restores the uncached query path. |
| `POSTGRES_SHARED_BUFFERS` | `256MB` | `shared_buffers` of the bundled Postgres container; raise on a larger host. |
| `POSTGRES_WORK_MEM` | `8MB` | `work_mem` of the bundled Postgres container. |
| `POSTGRES_MAX_CONNECTIONS` | `100` | `max_connections` of the bundled Postgres container. |
| `QUEUES_DASHBOARD` | `false` | Bull Board queue dashboard at `/api/v1/admin/queues` (OWNER only). |
| `SETTINGS_SECRET` | derived from `JWT_SECRET` | Encrypts SMTP credentials saved in the panel. |

OAuth (Google / Yandex) is configured in the panel, not in `.env`.

### Cache and Redis settings in Compose

The bundled files pass `SHARE_AGGREGATE_CACHE_MS` and `ADMIN_METRICS_CACHE_MS`
to the app. To tune authentication, membership, feature flag or board caches,
map the settings explicitly. Save this override as `compose.local.yml` next to
`docker-compose.yml`, set the desired values in `.env` and validate the files.

```yaml
services:
  app:
    environment:
      AUTH_CACHE_TTL_MS: "${AUTH_CACHE_TTL_MS:-15000}"
      AUTH_CACHE_MAX_ENTRIES: "${AUTH_CACHE_MAX_ENTRIES:-5000}"
      MEMBERSHIP_CACHE_TTL_MS: "${MEMBERSHIP_CACHE_TTL_MS:-30000}"
      MEMBERSHIP_CACHE_MAX_ENTRIES: "${MEMBERSHIP_CACHE_MAX_ENTRIES:-10000}"
      FEATURE_FLAG_CACHE_MS: "${FEATURE_FLAG_CACHE_MS:-30000}"
      FEATURE_FLAG_CACHE_MAX_ENTRIES: "${FEATURE_FLAG_CACHE_MAX_ENTRIES:-64}"
      BOARD_AGGREGATE_CACHE_ENTRIES: "${BOARD_AGGREGATE_CACHE_ENTRIES:-32}"
      BOARD_AGGREGATE_CACHE_BYTES: "${BOARD_AGGREGATE_CACHE_BYTES:-33554432}"
```

```bash
docker compose -f docker-compose.yml -f compose.local.yml config --quiet
```

Include `-f docker-compose.yml -f compose.local.yml` in all Compose commands
for this installation, including the next `up` to recreate the app. If you
use `docker-compose.scale.yml`, put it between those two files.

Both Compose files use `${REDIS_URL:-redis://redis:6379}`. An empty
`REDIS_URL=` in `.env` still selects the bundled Redis. For a **single API
process** only, you can add `REDIS_URL: ""` under `services.app.environment`
in the override to use in-process queues and counters. The Redis container
and its startup dependency remain. Keep Redis enabled for multiple replicas.

### Documentation links

The self-host image serves the application and API. `GET /` and `HEAD /`
redirect to `/app/`, which hosts boards, accounts, the admin console,
invitations and public shares. Public documentation is hosted separately.
Keep a copy of the [offline runbook](runbooks.md) with the installation.

First check that the installed Compose file forwards `DOCS_BASE_URL` to `app`.
If it does not, use the help options documented for that release.

Leave `DOCS_BASE_URL=` in `.env` until the operator has verified a permanent
HTTPS destination. The empty setting disables links to public guides and the
return link on both sign-in screens. When
ready, set the base to the website root, optionally including its deployment
prefix. Exclude credentials, query, fragment, language and `/docs/` suffix.
The UI appends `docs/` for English or `ru/docs/` for Russian. The sign-in
links open the site root for English and append `ru/` for Russian without
sending the application URL as a referrer.
A missing or invalid address yields `docsBaseUrl: null` in
`GET /api/v1/auth/config`.

On a single-host stack, apply the setting with

```bash
docker compose up -d --wait --no-deps --force-recreate app
```

Keep the same image tag. Check the config endpoint, reload the UI and open
Help in both languages. If the destination goes offline, set `DOCS_BASE_URL=`,
clear any exported override and repeat the command. No rebuild is necessary.
For a scaled deployment, recreate all replicas and refresh the proxy as in
[Rolling update and rollback](#rolling-update-and-rollback).

### Static nginx

For an optional standalone nginx serving the UI, build the backend helpers
and UI from the same checkout. The API can run with an empty `STATIC_DIR`
and `UI_BASE=/app/` to keep OAuth redirects correct.

```bash
npm ci
npm run build:backend
UI_BASE=/app/ npm run build
node scripts/generate-nginx-csp.mjs ui/dist > janosik-csp.conf
```

Mount `deploy/nginx.conf` as `/etc/nginx/conf.d/default.conf`, the generated
include as `/etc/nginx/janosik-csp.conf`, `ui/dist` as
`/usr/share/nginx/html-app` and `deploy/errors` as `/etc/janosik-errors`.
Use read-only mounts accessible to the nginx worker. The upstream `app:3000`
must resolve. Run `nginx -t` before starting or reloading. Replace the CSP
include and UI together on each release. The scale proxies instead use
the headers from each replica and mount their own local recovery pages.

---

## 5. Email (optional)

Without SMTP no mail is sent and password registration is unavailable, except for the one-time `ALLOW_BOOTSTRAP_USER` first account. Configure email in the master panel before opening registration. To link OAuth to an existing password account, sign in with the password, open Account → Security, and link a provider using the same email address.
Production logs omit message contents, including codes.

To send real mail, open `PUBLIC_ORIGIN/app/admin` → **Settings → Email service**, pick a
preset (Gmail / Yandex / Mail.ru / Brevo / SendGrid / custom SMTP), paste the
credentials and enable delivery. Gmail/Yandex/Mail.ru need an **app password**
(2-step verification on), not your login password.

---

## 6. Operations

For an installer-created instance, keep the generated `COMPOSE_PROJECT_NAME`,
secrets and volume names. Before changing the tag, follow
[upgrade and rollback](runbooks.md#upgrade) and check the requirements below.

### Logs

Open **Master panel → Settings → Observability → Logs** to investigate an
event. In the browser's Network tab, select the request and copy its
`X-Request-Id` response header. The journal searches retained events across
all time for that ID. User-facing error screens omit diagnostic IDs.

Select an object type and enter a key such as `JC-129` to see its recorded
history. PostgreSQL stores this index separately from the rotating files.
Allow additional database and backup space as requests accumulate. See
[Local diagnostic journal](local-log-journal.md) for coverage and retention.

The Compose stack runs `log-journal` in a separate process on a private
network. Its persistent `janosik-journal` volume defaults to **10 files of
100 MiB each**, including the active file. On rotation, only the oldest file
is removed. Event indexes are stored in the same files. The size limit applies
to retained files and excludes transient SQLite transaction data.

```bash
docker compose ps log-journal
docker compose restart log-journal  # if the admin journal reports an outage
docker compose logs -f app          # container output
docker compose logs --tail=200 app
```

### Upgrade

Follow the [upgrade procedure](runbooks.md#upgrade). Prepare `compose.next.yml`
and pin `JANOSIK_TAG` in `.env.next`. Keep the running files until the final
backup is verified. Check the root redirect, SPA and API readiness independently.

For a migration that changes master session storage or TOTP validation,
schedule a maintenance window. Drain master sign-ins and stop all API
replicas, including a single-instance app. Verify that every host’s clock is
synchronized. If any master uses TOTP, wait at least **90 seconds** after
the last replica stops, plus any remaining clock difference between hosts.
This covers all three accepted 30-second steps. Apply migrations once and
resume traffic only after all replicas run the same image. If a master
session cannot refresh, sign in again.

On large installations, build the indexes for content retention, agent
history and inbox notifications concurrently before starting the API.
This avoids waiting for an inline table scan during startup. The inbox
indexes are `AttentionNotification_userId_type_createdAt_idx` and
`AttentionNotification_cardId_idx`. The index script creates the nullable
`cardId` column if needed. Migrations reuse the indexes.

For a direct Node.js deployment, run these commands in order.

```bash
npm run db:indexes -w backend
npm run prisma:deploy -w backend
```

On Compose, confirm that PostgreSQL is running and accepting connections.
Use the target image and skip dependencies so the migration service cannot
start before the indexes are ready.

```bash
docker compose run --rm --no-deps --entrypoint node app scripts/db-indexes.cjs
```

If existing boards have no reserved prefixes, follow the
[board key migration](runbooks.md#board-key-migration) before starting the API.
Return to the [upgrade procedure](runbooks.md#upgrade) to start the collector
and app. Compose applies migrations on startup. If you skip the prebuild, allow a
quiet window for the database to build missing indexes inline.

### Command log growth and retention

The board's command log is a monthly partitioned PostgreSQL table
(`Command_YYYYMM`). The maintenance job `ensure-command-partitions` keeps the
previous, current and next three months present; `sweep-commands` drops whole
months older than the retention window instead of deleting rows one by one.
The default window is 30 days (`PURGE_AFTER_DAYS`, or the retention setting in
the master panel). A large agent swarm writes 25–50 commands per second; at
50/s, 30 days is roughly 130 million commands. Because partitions are monthly,
the live window is effectively 30–60 days; budget ~2× the nominal rows and
storage. The command-specific sweep
budget is 1M rows per table per hourly run (24M/day), so the 30-day target
holds only while the scheduler runs; a paused scheduler makes the effective
window longer. Check the `commandLog` field of
`GET /api/v1/admin/observability` for partition size, dead tuples and vacuum times.
`defaultRows` is an exact count and should stay at zero — a growing default
partition means a month was skipped or a restored row fell outside the
pre-created range. The `registry` block reports the unpartitioned `CommandKey`
table (rows, bytes, dead tuples, vacuum); it is drained in bounded orphan
sweeps rather than month DDL, so its dead tuples after a sweep are expected
and autovacuum must keep up.

The database builds the `CommandKey(boardId)` index inline for a small
registry (under 1M rows / 64 MiB). For a larger registry, run the `ensure-command-key-index`
maintenance job (or `POST /admin/maintenance/run` with that job) in a quiet
window. It uses `CREATE INDEX CONCURRENTLY`, so writes continue, but reserve
index + WAL free space and expect I/O. The job runs first in the `all`
scheduler order; a direct board/demo purge checks the index and skips only the
bounded key-orphan pass when it is still absent.

Before a migration that copies and reindexes the command log, take a
`pg_dump` and reserve free space for roughly twice the log size. Stop all API
replicas and schedule downtime for the entire transaction. The database holds
an `ACCESS EXCLUSIVE` lock while copying rows and building indexes. Restore
from backup if you need to roll back.

### Scaling (streams and multiple nodes)

The default stack runs one `app` container, which serves a normal team
comfortably. Two knobs matter when a single process grows, and both have safe
defaults:

- **Live streams.** Every open board (and public share) holds one SSE
  connection (~0.1–0.17 MB each). Past a cap the instance refuses new streams
  with `503` + `Retry-After` instead of exhausting memory. While streams are
  open, it logs the active connection count once a minute. Tune with `SSE_MAX_CONNECTIONS`
  (per instance, default `5000`), `SSE_MAX_PER_USER` (default `32`) and
  `SSE_MAX_PER_BOARD` (default `0` = unlimited — a swarm legitimately holds
  many). `0` means unlimited for each. Board events are serialized once per
  event and written to every stream as the same buffer; a reader that stops
  draining is disconnected after the soft `SSE_MAX_BUFFER_BYTES` (default
  `128 KiB`; the already-accepted in-flight frame is extra, and `0` means no
  queue), `SSE_SLOW_CLOSE_MS` (default `60 s`; `0` disables only this timer)
  or the 5 s burst guard for a batch burst, then resumes from `?since=`. The
  hard guard is 16 MiB, or 2x the soft bound when it is above 8 MiB. Live and
  replayed command frames are shared Buffers (command cache up to 32 MiB); the
  guard bounds queue references, not per-subscriber copies. Catch-up first
  runs a `LIMIT max+1` count and a 20-row logical `octet_length` sample
  (bounded detoast, 1.25 variance factor), then rows are read in 10-row pages
  under a process-wide 32 MiB / 6-slot budget held until the sequencer emitted
  them; excess or oversized reconnects answer `resync` instead of replaying
  forever.
  `SSE_MAX_BUFFER_BYTES=0` affects only the blocked queue, not this catch-up
  budget.
  This pre-serialized path is for authenticated member streams; public share
  SSE still uses Nest's per-subscriber writer. Both limits are forwarded by
  the compose file.
- **Heap.** `NODE_OPTIONS=--max-old-space-size=…` (default `1024`) caps V8's old
  space so a surge triggers GC rather than the container OOM-killer, which would
  drop every open connection at once.

#### 2–4 API replicas behind nginx or Caddy

`docker-compose.scale.yml` is an overlay that runs 2–4 API replicas behind one
proxy. It is optional and does not change the single-container install. It and
the `deploy/scale/` and `deploy/errors/` files ship with the source tree at the release tag; an
installer-created directory that only has `docker-compose.yml` needs those
files copied beside it (the compose paths are relative to the project root).
For a local build, run `docker build -t janosik-local:dev .` at the root of
a fresh checkout. Set `JANOSIK_IMAGE=janosik-local` and `JANOSIK_TAG=dev`
in its configured `.env` so `app`, `migrate` and `log-journal` use the same
image. This example assumes the optional MCP profile is off.

**Proxy trust.** For the bundled single proxy, set `TRUST_PROXY=1` or omit
the variable to use the overlay default. An explicit `TRUST_PROXY=0` in `.env`
overrides that default. The API would then see the proxy address for all
clients and apply rate limits to the wrong address.

Before stopping the single instance, check `docker compose config --services`.
If `log-journal` is absent, use the scaling instructions in the installed
tag's `docs/SELF-HOSTING.md`. Do not mix files from different releases.
The following block checks the overlay and bind mounts before downtime.
Run it as a single block after verifying a backup. Named volumes are preserved.

```bash
(
  set -e
  docker compose -f docker-compose.yml -f docker-compose.scale.yml config --quiet app migrate proxy log-journal
  for file in deploy/scale/nginx-main.conf deploy/scale/nginx.conf deploy/scale/Caddyfile \
              deploy/errors/gateway.html deploy/errors/gateway-ru.html \
              deploy/errors/gateway.css deploy/errors/gateway-diagnostic.txt; do
    test -s "$file" || { echo "Missing $file" >&2; exit 1; }
  done
  docker compose down
  docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --wait --no-deps log-journal
  docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --wait proxy
)
```

The resulting topology is:

```text
browser / agents
      │  :3000 (or an external TLS proxy in front)
      ▼
  proxy (nginx by default, or Caddy)
      │  round-robin, no sticky sessions
      ├── app-1 ─┐
      ├── app-2  ├── PostgreSQL (one connection pool per replica)
      └── app-N ─┘── Redis (queues, SSE fan-out, shared limiter)
             shared uploads volume
```

- The proxy is the only published service; the replicas use the internal `app`
  alias and no host ports. `docker compose -f docker-compose.yml -f
  docker-compose.scale.yml ps` shows `…-app-1`, `…-app-2`, and so on.
- The application image includes the UI. Attachments and avatars
  live on the shared `janosik-uploads` volume. Static and file downloads can be
  served by any replica.
- No sticky sessions are required. Access tokens are stateless, and an SSE
  client reconnects with `?since=<lastSeq>`, so it may land on a different
  replica and still replay the command log.
- A one-shot `migrate` service applies the schema once; replicas start with
  `MIGRATE_ON_BOOT=false`. A single-container install still migrates on boot.

Select Caddy instead of nginx by changing only the image (both configs are
mounted; each image reads its own):

```bash
JANOSIK_PROXY_IMAGE=caddy:2-alpine \
  docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --wait proxy
```

With Caddy handling TLS, replace the public `:8080` listener with your domain,
remove `auto_https off` and publish ports `80:80` and `443:443`. Set
`PUBLIC_ORIGIN` to the HTTPS origin. Keep the Compose readiness probe working
by adding a separate, unpublished HTTP listener for `127.0.0.1:8080/healthz`
that forwards to `app:3000/api/v1/health/ready`.

Change the replica count for this run (the overlay default is `3`):

```bash
docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d \
  --scale app=4 --wait
```

#### Sizing

Use these estimates as starting points. Measure the actual load on a
dedicated host before committing to a service level. Configuration and unit
tests alone do not establish the capacity of a multi-replica deployment.

| Host | Replicas | Per-replica CPU / memory | V8 heap | `DB_CONNECTION_LIMIT` | `SSE_MAX_CONNECTIONS` | Postgres |
| --- | --- | --- | --- | --- | --- | --- |
| 4 vCPU / 8 GB | 3 | `API_CPUS=1.0`, `API_MEMORY_LIMIT=1536M` | 768 MB | 10 (30 total) | 2000 (6000 total) | `shared_buffers=512MB`, `work_mem=8MB`, `max_connections=100` |
| 16 vCPU / 32 GB | 4 | `API_CPUS=3.0`, `API_MEMORY_LIMIT=5G` | 3.5 GB | 15 (60 total) | 5000 (20000 total) | `shared_buffers=4GB`, `work_mem=16MB`, `max_connections=200` |

The proxy holds both the client and upstream SSE connection, so its limits are
part of the host budget:

| Host | `PROXY_CPUS` | `PROXY_MEMORY_LIMIT` | `PROXY_NOFILE` | nginx main config |
| --- | --- | --- | --- | --- |
| 4 vCPU / 8 GB | 0.5 | 512 MB | 131072 | `worker_processes 4`, `worker_connections 65536`, `worker_rlimit_nofile 131072` |
| 16 vCPU / 32 GB | 1.0 | 1 GB | 131072 | same four workers; 65 536 connections per worker |

`deploy/scale/nginx-main.conf` is mounted as `/etc/nginx/nginx.conf`; the stock
nginx image's `worker_connections 1024` is not enough for the documented 6k/20k
streams. The same proxy limits apply when `JANOSIK_PROXY_IMAGE=caddy:2-alpine`.
`worker_rlimit_nofile` cannot exceed the container's hard nofile limit; the
container limit is `PROXY_NOFILE` (default 131 072). Keep
`PROXY_NOFILE >= worker_rlimit_nofile`; if the host or Docker enforces a smaller
limit, lower `PROXY_NOFILE` and the nginx value together.

The supported production range is **2–4 replicas** (the overlay defaults to 3).
Use one replica only for a rollback. Compose itself does not range-check the
value: a direct `docker compose ... up` with `API_REPLICAS=5` starts five
replicas, while `deploy/scale/rollout.sh` rejects it. Precedence is shell
environment → `.env` → overlay default (`3`).

Keep this inequality with headroom for the migration job and an admin CLI
session:

```text
replicas × DB_CONNECTION_LIMIT + ~10 < POSTGRES_MAX_CONNECTIONS
```

The bundled Postgres is sized for a small self-host. On the 16 vCPU host raise
`POSTGRES_SHARED_BUFFERS`, `POSTGRES_WORK_MEM` and `POSTGRES_MAX_CONNECTIONS`
in `.env`. Beyond roughly eight API replicas, add PgBouncer instead of raising
`max_connections` further.

Set the per-replica limits in `.env`; the overlay reads them:

```dotenv
API_REPLICAS=3
API_CPUS=1.0
API_MEMORY_LIMIT=1536M
API_NOFILE=65536
NODE_OPTIONS=--max-old-space-size=768
DB_CONNECTION_LIMIT=10
SSE_MAX_CONNECTIONS=2000
PROXY_CPUS=0.5
PROXY_MEMORY_LIMIT=512M
PROXY_NOFILE=131072
JANOSIK_PROXY_IMAGE=nginx:1.27-alpine
```

`ulimits.nofile` is raised to 65 536 per replica and 131 072 for the proxy.
Memory and CPU ceilings are `deploy.resources.limits`; the V8 heap must stay
below the memory ceiling (leave roughly 300–500 MB for Node, Prisma and native
buffers).

#### Redis and cross-replica consistency

The base Compose stack already sets `REDIS_URL=redis://redis:6379`. With it:

- the global `@nestjs/throttler` counters are shared, so N replicas do not
  multiply `THROTTLE_LIMIT`;
- a master-panel rate-limit edit travels over the realtime control channel and
  applies on every replica without a restart;
- board SSE frames, presence-independent events and cache invalidations cross
  replicas;
- BullMQ workers spread across replicas.

A single replica without Redis uses an in-process limiter and local SSE
fan-out. Cache invalidation is bounded by the
10–30 s TTL. A multi-replica install must set it. If Redis is configured but
unreachable, readiness answers `503`; rate limiting fails open to per-replica
counters and cross-replica SSE stops until Redis returns.

Known state and scope (Redis does not make every guard cluster-wide):

| State | Scope |
| --- | --- |
| Global per-principal `@nestjs/throttler` counters | **Cluster-wide** through Redis. |
| Live `THROTTLE_LIMIT` edits from the master panel | **Cluster-wide** through the realtime control channel; if Redis is down, local only until restart. |
| Login backoff | Redis-shared while Redis is healthy; bounded in-memory fallback per replica during an outage. |
| TTL caches (auth/membership/flags) | Per replica, invalidated through Redis; the 10–30 s TTL bounds a missed frame. |
| `BOARD_READ_CAP` / waiting room | Per replica. |
| Panel per-user rate limit | Per replica. |
| Explicit/default API-token limits | Per replica. |
| Agent session/board budgets and the bounded board command queue | Per replica. Allow for these limits on each replica when sizing the cluster. |
| Public-share per-token and OG limits | Per replica. |
| `SSE_MAX_CONNECTIONS`, `SSE_MAX_PER_USER`, `SSE_MAX_PER_BOARD` | Per replica. Anonymous public-share streams are capped per instance and per board, not per user. |
| Presence | Per replica. Two people may see different rosters depending on which replica their stream hit. |

With N replicas the effective ceiling of every per-replica row is N× its
configured value. Keep those values conservative and treat the shared
per-principal `THROTTLE_LIMIT` as the primary fairness guard.

#### Proxy behavior

The bundled configs live in `deploy/scale/nginx-main.conf`,
`deploy/scale/nginx.conf` and `deploy/scale/Caddyfile`:

- the full nginx main config raises `worker_connections` to 65 536 and
  `worker_rlimit_nofile` to 131 072 (the stock image's 1024 would cap the
  documented 6k/20k streams); nginx uses a shared upstream zone and
  `proxy_next_upstream_tries 0`, so a stale 3–4 replica rollout tries every
  healthy upstream;
- Caddy uses round-robin with `lb_try_duration`, `fail_duration` and
  `max_fails`, and proxies `/healthz` to the API readiness probe;
- gzip for identity text/CSS/JS/JSON (nginx also compresses identity API
  JSON; Caddy excludes `/api/` so the API negotiates its own encoding and SSE
  stays untouched); the API's own gzip/Brotli board reads pass through without
  a second compression;
- SSE locations (`/api/v1/boards/:id/events`, `/api/v1/share/:token/events`)
  disable buffering and use 3600 s read/send timeouts above the 60 s PAT /
  25 s human keep-alives, plus a 3600 s downstream nginx `send_timeout`
  (the default 60 s would cut a PAT stream during its 0–6 s keep-alive jitter);
  ordinary API requests use 90 s (covering the 60 s ready long-poll), and
  uploads/downloads use the long timeout without proxy buffering;
- `client_max_body_size 30m` for nginx attachments, imports and command
  batches; Caddy has no 1 MB body default and streams request bodies;
- upload routes (`cards/:id/attachments`, `users/*/avatar`, `boards/import`)
  and attachment/avatar downloads stream with the long timeout and a 3600 s
  `client_body_timeout`, so a slow 25 MB body does not get 408;
- static assets and uploads are forwarded to a replica with their existing
  `Cache-Control`/`ETag` headers preserved; nginx also caches content-hashed
  `/app/assets/` output for 7 days in a bounded 1 GB cache,
  while Caddy forwards it without an extra cache;
- the proxy's CPU/memory/nofile limits are part of the sizing table above.

If an external TLS terminator sits in front, the nginx config preserves its
`X-Forwarded-Proto` and sets `TRUST_PROXY=2` (the external hop plus the Compose
proxy). Prefer terminating TLS in Caddy when using that image, or add only the
outer proxy's exact CIDR to `servers { trusted_proxies static … }`; do not
trust every private address, because direct LAN clients could then spoof
`X-Forwarded-For`.

Run the configuration checks from the repository root. They use temporary
nginx, Caddy and Node.js containers to check syntax and proxy responses.
Checks that require unavailable local images are skipped.

```bash
docker pull nginx:1.27-alpine && docker pull caddy:2-alpine && docker pull node:24-alpine
npm run deploy:test
```

For a live end-to-end check of cross-replica SSE (Linux Docker host; the cheap
unit smoke runs in the normal backend suite):

```bash
JANOSIK_TOKEN=jnk_… JANOSIK_BOARD_ID=<board-id> node deploy/scale/smoke-sse.mjs
```

It reads the board from one replica, opens the stream on another, commits an
`ADD_CARD` on the first, waits for the frame on the second, then deletes the
card.

#### Rolling update and rollback

First complete the [backup](runbooks.md#backup) and check the
[migration prerequisites](#upgrade), including the TOTP waiting period
when applicable. Keep traffic paused while you switch replicas.

A rollout re-creates the API service from the new image. Plain Compose replaces
a service as a unit, so there can be a short window with no API replica ready;
the proxy retries another upstream and SSE clients reconnect with `?since=`, but
this is not a zero-downtime rollout. Re-creating the proxy itself (needed when
its image or resource limits change) also has a brief public gap. On `SIGTERM`
the API completes its open streams and closes listeners (the image declares
`STOPSIGNAL SIGTERM`), so a replica stops without waiting for the whole
keep-alive period.

Check `API_REPLICAS` before updating. An exported value overrides `.env` and
can reduce the number of replicas. Unset it to use `.env` or the default of 3.
The script below uses only `docker-compose.yml` and `docker-compose.scale.yml`.
If you also use `compose.local.yml`, follow the manual procedure instead,
appending `-f compose.local.yml` inside the `COMPOSE` string. Set
`RUN_MIGRATIONS=false` for the script only if the schema is unchanged.

```bash
./deploy/scale/rollout.sh
```

Manual equivalent:

```bash
COMPOSE="docker compose -f docker-compose.yml -f docker-compose.scale.yml"

# 1. Pull and start the collector before the one-shot migration job.
$COMPOSE pull
$COMPOSE up -d --wait --no-deps log-journal
# Run when the release changes the schema.
$COMPOSE run --rm migrate

# If existing boards lack prefixes, keep all writers stopped and complete
# docs/runbooks.md#board-key-migration with both Compose files before step 2.

# 2. Re-create the API service; --wait gates on health. The replica count is
#    API_REPLICAS / deploy.replicas, not a forced --scale value.
$COMPOSE up -d --no-deps app --wait

# 3. Re-create the proxy if its image or resource limits changed, then refresh
#    its replica list. nginx resolves `app` at startup, so the reload is
#    required after scaling or replacing replicas.
$COMPOSE up -d --no-deps proxy --wait
$COMPOSE exec -T proxy nginx -s reload
# Caddy variant:
# $COMPOSE exec -T proxy caddy reload --config /etc/caddy/Caddyfile

# 4. Confirm readiness through the proxy.
curl -fsS http://localhost:3000/api/v1/health/ready
```

For true zero-downtime rolling updates use an orchestrator (Swarm, Kubernetes)
or a blue/green proxy setup. The Compose path above is the supported
self-hosted middle ground: health-gated re-creation, proxy retries and SSE
resume, not a guarantee of no dropped request.

Rollback to **one replica behind the same proxy** (keeps the topology and any
TLS/domain wiring; the quickest safe step):

```bash
$COMPOSE up -d --scale app=1 --wait proxy
$COMPOSE exec -T proxy nginx -s reload
```

Rollback to the **single-container install**:

```bash
$COMPOSE down                    # keeps the named volumes
docker compose up -d --wait --no-deps log-journal
docker compose up -d --wait app  # the base stack publishes app on PORT again
```

Use the [rollback procedure](runbooks.md#upgrade-rollback) to restore the
matching image, configuration and compatible data. Keep traffic paused while
switching replicas and reloading the proxy.

#### Multi-host limits

The bundled stack is designed for replicas on **one Docker host**: they share
the `janosik-uploads` volume through the local Docker engine. Running replicas
on several hosts requires a shared POSIX filesystem for uploads (NFS, CephFS,
or an equivalent) and a shared Redis/Postgres reachable from every host.
Object storage for attachments is not implemented. Compose healthchecks are
not active load-balancer checks either: the proxy keeps forwarding to a
container that becomes unhealthy until it is removed or the proxy is reloaded.

### Backup, restore and rollback

Pause writers before copying PostgreSQL, uploads, journal segments and
configuration. Board exports omit uploaded files. Follow the
[operations runbook](runbooks.md) to verify a complete backup set, rehearse
recovery in isolation and restore the backed-up deployment. Run the
[agent launch checklist](agent-launch.md) ([Русский](agent-launch.ru.md))
before enabling agent writes again.

### Stop / uninstall

To stop the stack and keep its named volumes, run the following command.

```bash
docker compose down
```

**Permanent removal only.** `docker compose down -v` deletes the named
volumes, including the database, Redis, uploads, journal and journal
credentials. Verify an off-host backup before deleting any volumes.
Keep all volumes during an upgrade or recovery.

---

## 7. Data locations

| Data | Where |
| --- | --- |
| Database | Docker volume `janosik-pgdata` |
| Redis | Docker volume `janosik-redisdata` |
| Attachments & avatars | Docker volume `janosik-uploads` |
| SQLite journal segments and `retention.json` | Docker volume `janosik-journal` |
| Journal credentials | Separate volumes `janosik-journal-write`, `janosik-journal-mcp`, `janosik-journal-read`, `janosik-journal-manage` |
| Configuration | `.env` next to `docker-compose.yml` |

By default, Compose prefixes these volume names with the project name.

---

## 8. Troubleshooting

**The app container restarts in a loop, logs mention "Refusing to start".**
You set `PUBLIC_ORIGIN` to an `http://` URL while `COOKIE_SECURE` is on (or
unset). Either serve over HTTPS, or — for a LAN trial only — set
`COOKIE_SECURE=false` and restart.

**Login works, then I'm bounced to the sign-in screen after ~15 minutes.**
The refresh cookie is being dropped. Almost always: the app is reached over
HTTP but `COOKIE_SECURE=true`, or a proxy isn't forwarding `X-Forwarded-Proto`.
Fix the TLS/proxy setup rather than lowering `COOKIE_SECURE`.

**Realtime edits don't appear in another browser.**
A proxy is buffering the SSE stream. Ensure it forwards to `127.0.0.1:3000`
(the API sends `X-Accel-Buffering: no`), and for nginx add `proxy_buffering off`.
In the scaled Compose stack use the bundled `deploy/scale/nginx.conf` or
`deploy/scale/Caddyfile`, which already disable buffering and set a 3600 s
timeout.

**502/504 after scaling or replacing replicas.**
nginx resolves the `app` service at startup and keeps the old replica IPs.
Reload it after a scale/rollout:
`docker compose -f docker-compose.yml -f docker-compose.scale.yml exec -T proxy nginx -s reload`
(or `caddy reload`). Until then `proxy_next_upstream` retries a request to
another replica, but the resolved list is stale.

**Rate limits or the audit log show the proxy's IP.**
Set `TRUST_PROXY=1` (and make sure the proxy sends `X-Forwarded-For`). The
scaled overlay defaults it to `1`; if an external TLS proxy sits in front of
the Compose proxy, use `TRUST_PROXY=2`.

**Limits multiply when I add replicas.**
Make sure `REDIS_URL` is set on every replica. Without it the global throttler
counts per process. The agent session/board budgets and the board command queue
remain per replica by design; see the known limits in the scaling section.

**Emails never arrive.**
Without `SMTP_*` the app cannot deliver email. Configure SMTP in `.env` or
configure **Email service** in the panel; production logs do not contain codes.

**`docker compose up` fails with "set JWT_SECRET".**
Compose did not receive a value for `JWT_SECRET`. Check the installation
directory, `.env` and shell overrides. For a new installation, set it to the
output of `openssl rand -hex 32`. For an existing installation, recover the
original secret from a protected backup. Preserve the rest of the configuration.

---

## 9. Security checklist

- [ ] Served over **HTTPS**, with `COOKIE_SECURE=true`.
- [ ] Strong, unique `JWT_SECRET` and `POSTGRES_PASSWORD`.
- [ ] `ALLOW_REGISTRATION=false` once your account exists.
- [ ] Reverse proxy in front, `TRUST_PROXY=1`.
- [ ] Only 80/443 exposed; the database and Redis stay internal.
- [ ] Back up PostgreSQL, uploads and the journal together. Test restoration regularly.
- [ ] Apply security fixes using the [upgrade procedure](runbooks.md#upgrade).

Report vulnerabilities privately — see [SECURITY.md](../SECURITY.md).

## Publishing a self-host release (maintainers)

The installer selects the latest stable GitHub Release and downloads the
Compose file from its tag. CI publishes `ghcr.io/vitalytolstik/janosik:<tag>`
and `:latest` for a stable `vX.Y.Z` tag, after the verification and Docker
smoke jobs pass. A tag alone does not create a GitHub Release.

1. Prepare the version, contracts, release notes and operator checks using
   the [release handoff](runbooks.md#release-handoff). The website has a
   separate build and records which product release its guides describe.
2. Merge and verify the changes, then push the matching `vX.Y.Z` tag from that
   commit. CI checks the tag against the root version and lockfile before it
   publishes images. Wait for both architectures.
3. Ensure the GHCR package is public and test an anonymous pull of the tagged
   image. Package visibility can require a one-time change in GitHub settings.
4. Publish the GitHub Release for that same tag with release and upgrade notes.
   Only publish it after the image is available: the installer treats the latest
   stable release as ready to install.
5. From a clean host with Docker, Compose, curl and OpenSSL, run the documented
   installer without registry credentials, create an account and check MCP.

For pre-release tags, CI publishes a tag-specific image but does not move
`:latest`. GitHub's latest release endpoint excludes pre-releases; the installer
uses stable releases only.

### Password recovery

Users with a verified email address and a local password can choose **Forgot password?** on the sign-in screen. When outgoing email is enabled, they receive a single-use recovery code valid for 15 minutes. A new request after the one-minute per-account cooldown replaces the previous code. The response does not disclose whether the account exists. Disabled accounts and OAuth-only accounts cannot use this flow; OAuth users should sign in with their provider.

A successful reset revokes refresh sessions and personal API keys and invalidates previously issued user access tokens. If email is disabled or delivery is unavailable, an instance owner can reset the user's password from the admin panel. Configure and test SMTP in the admin panel before relying on recovery.

Password recovery requests, successful and failed confirmations, and rate-limit violations appear in the admin audit log as `user.password_reset_*` events. Events are aggregated by IP and minute; codes and passwords are never recorded. Recovery emails are limited to one per account per minute, and requests are limited to three per IP per hour and confirmations to ten per IP per minute. Redis shares rate limits between instances when configured; otherwise limits are held in process.
