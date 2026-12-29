# Self-hosting

This guide covers the four-service stack with the app at `/app/` and the
API at `/api/v1`. The installer uses the latest stable release. Check
`docker compose config --services` in the installation directory. If
`log-journal` is absent, use `docs/SELF-HOSTING.md` from the installed tag
for backup, restore and scaling. For upgrades follow the [target release checklist](upgrade-checklist.md).
Check that the release's Compose file
passes `DOCS_BASE_URL` to `app` before configuring help links.

See [Self-hosted limits](limits.md) for file sizes, board and card limits, request rates and agent settings.

## What the stack runs

Compose runs four services by default. Run `docker compose config --services`
in the installation directory to check the configuration.

- **`app`** runs the API, interface, master panel and background jobs.
  It listens on port `3000`. Its image is `ghcr.io/vitalytolstik/janosik`;
  `JANOSIK_TAG` selects the version and defaults to `latest`.
- **`postgres`** — the `postgres:16-alpine` database for boards, users,
  commands and the audit log.
- **`redis`** — the `redis:7-alpine` service for background jobs, including
  mail, transcoding, maintenance and exports.
- **`log-journal`** stores diagnostic events on a private network.

The optional **`mcp`** service (image
`ghcr.io/vitalytolstik/janosik-mcp`) runs the shared MCP Streamable HTTP
gateway for many agents when you add `--profile mcp`. It listens on port
`8080`, is bound to `127.0.0.1` by default, and keeps its sessions in memory.
See [Connect MCP](#connect-mcp).

`postgres` and `redis` stay internal. The app port is published by default;
the optional gateway publishes only `127.0.0.1:8080`. On boot the `app`
container applies database migrations, then starts the API.

To run 2–4 API replicas behind the bundled nginx or Caddy proxy, see
[Scale horizontally](#scale-horizontally-24-api-replicas).

The container starts as root only to hand the uploads volume to the
unprivileged `node` user,
then runs migrations, the API and ffmpeg as `node`. Before that it checks two
settings: it refuses to start while `POSTGRES_PASSWORD` is still the example
`change-me`, and it logs a reminder at every start while
`ALLOW_REGISTRATION=true`.

Help links appear only when the administrator sets `DOCS_BASE_URL` to an HTTPS site root.

## Platforms and installation

Janosik runs in a browser and requires a running server. Use Docker on Linux,
macOS (Intel or Apple Silicon), or Windows with Docker Desktop and WSL2. Docker
downloads the appropriate Linux `amd64` or `arm64` image automatically.
GitHub release archives contain source code; there is no standalone Windows
`.exe` or macOS `.dmg` installer.

The installer starts a local trial. To connect from another device, follow
the LAN or HTTPS instructions below.

## Prerequisites

- A host with Docker Engine 24 or newer and the Docker Compose v2 plugin.
- Port `3210` free for the default local installer; manual LAN examples use
  port `3000`. For a public deployment, use ports `80` and `443` with a
  reverse proxy.
- A domain name for HTTPS (optional for a trial, required for real use).

Check your host:

```bash
docker --version
docker compose version
```

Installing Docker on your own machine is covered in
[Install Docker by operating system](#install-docker-by-operating-system)
below.

## Trial on a LAN or localhost

Good for kicking the tyres. Not for exposing to the internet.

For a trial on Linux, macOS or Windows with WSL2, install Docker, Compose,
curl and OpenSSL, then run:

```bash
curl -fsSLO https://raw.githubusercontent.com/VitalyTolstik/janosik/main/install.sh && bash install.sh
```

Open `http://localhost:3210/app/`. The installer creates `janosik/.env` and
`janosik/docker-compose.yml`, generates unique secrets, and listens only on
localhost. It uses the latest stable GitHub release and its matching image;
both must be published first. To change the directory or port, set
`JANOSIK_INSTALL_DIR` or `JANOSIK_INSTALL_PORT` when running `bash install.sh`.
It refuses to overwrite existing files. After a startup error, correct it and
run `docker compose up -d` in the installation directory.

For a LAN trial or manual setup, set the shell variable `RELEASE` to a tag
from [GitHub Releases](https://github.com/VitalyTolstik/janosik/releases).
Use `export RELEASE=TAG`, replacing `TAG` with that tag. Use it for the image,
Compose file and environment template.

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

- `JWT_SECRET`: generate one with `openssl rand -hex 32`.
- Run `openssl rand -hex 32` again for a separate, URL-safe `POSTGRES_PASSWORD`.
- On a trusted LAN, set `APP_BIND_ADDRESS=<host-ip>` and `PUBLIC_ORIGIN=http://<host-ip>:3000`.
  For local access only, set `APP_BIND_ADDRESS=127.0.0.1` and `PUBLIC_ORIGIN=http://localhost:3000`.
- Set `COOKIE_SECURE=false` for this plain-HTTP trial (the safe default is
  `true`; over HTTP the app refuses to boot rather than drop the cookie).

```bash
docker compose up -d
```

Open `http://<host-ip>:3000/app/`. Because this is plain HTTP, the app logs a
loud warning about `COOKIE_SECURE=false`. That is expected here.

## Production with a domain and HTTPS

The difference from the trial is that you stop publishing the app directly and
let a TLS-terminating proxy forward to `localhost:3000`.

### Configure `.env`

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

Set `PUBLIC_ORIGIN` to the public origin of the app for OAuth callbacks and cookie checks.
If converting an installer-created trial, keep its secrets and
`COMPOSE_PROJECT_NAME`. The installer sets `PORT=3210`; either change it to
`3000` for the examples below or configure the proxy for `127.0.0.1:3210`.

### Start the stack

```bash
docker compose up -d
```

The app is now on `localhost:3000`, reachable only from the host.

### Put TLS in front

**Caddy** provisions a Let's Encrypt certificate automatically:

```text
# /etc/caddy/Caddyfile
kanban.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl reload caddy
```

**nginx** terminates TLS and proxies everything to the app. The API sends
`X-Accel-Buffering: no`, but realtime still has a proxy requirement: turn
buffering off and set `proxy_read_timeout` above the 60 s PAT keep-alive
(`3600s` is safe). No other tuning is needed. Raise
`client_max_body_size`: nginx refuses bodies over 1 MB by default, which would
break attachments (up to 25 MB), board imports (25 MB), command/plan bodies
(10 MB) and large commands (2 MB) with a `413`.

```nginx
server {
    listen 443 ssl;
    server_name kanban.example.com;

    # ssl_certificate     /etc/letsencrypt/live/kanban.example.com/fullchain.pem;
    # ssl_certificate_key /etc/letsencrypt/live/kanban.example.com/privkey.pem;

    client_max_body_size 30m;         # attachments, imports, commands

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

**Traefik** works the same way: forward to `127.0.0.1:3000`, pass
`X-Forwarded-For` and `X-Forwarded-Proto`, and set `TRUST_PROXY=1` so rate
limits and the audit log see the real client IP instead of the proxy's. A
minimal file-provider config:

```yaml
# traefik dynamic configuration (file provider)
http:
  routers:
    janosik:
      rule: "Host(`kanban.example.com`)"
      entryPoints: [websecure]
      service: janosik
      tls:
        certResolver: letsencrypt
  services:
    janosik:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:3000"
```

### Firewall

Only the proxy ports (`80`, `443`) should be open. The app port `3000` and the
database and Redis ports stay internal.

## Scale horizontally (2–4 API replicas)

The default stack runs one `app` container. `docker-compose.scale.yml` is an
optional overlay that runs 2–4 API replicas behind nginx (default) or Caddy,
with a one-shot migration job. Copy the overlay, `deploy/scale/` and
`deploy/errors/` from the same release into the directory containing
`docker-compose.yml`. Use a Compose version supporting `!reset`.
For the bundled single proxy, set `TRUST_PROXY=1` or use the overlay default.
An explicit `0` prevents rate limits and audit events from using the client IP.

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

The topology is:

```text
clients → proxy :3000 → app-1 / app-2 / app-N
                              ├── PostgreSQL (pool per replica)
                              └── Redis (queues, SSE fan-out, limits)
                         shared uploads volume
```

The proxy is the only published service. The replicas share the internal
`app` alias, the UI is baked into every image, and attachments live on the
shared uploads volume. No sticky sessions are needed: access tokens are
stateless and an SSE client reconnects with `?since=<lastSeq>`, so it may land
on another replica and still replay the command log. The overlay sets
`TRUST_PROXY=1` for this one hop; if an external TLS proxy also sits in front,
set `TRUST_PROXY=2` so rate limits and the audit log see the real client IP.
The nginx config preserves the outer proxy's `X-Forwarded-Proto`; for Caddy,
either terminate TLS in Caddy or add only the outer proxy's exact CIDR to
`servers { trusted_proxies static … }`.

Use Caddy instead of nginx by changing the image (both configs are mounted):

```bash
JANOSIK_PROXY_IMAGE=caddy:2-alpine \
  docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --wait proxy
```

With Caddy handling TLS, replace the public `:8080` listener with your domain,
remove `auto_https off` and publish ports `80:80` and `443:443`. Set
`PUBLIC_ORIGIN` to the HTTPS origin. Keep the Compose readiness probe working
by adding a separate, unpublished HTTP listener for `127.0.0.1:8080/healthz`
that forwards to `app:3000/api/v1/health/ready`.

Override the overlay's default of three replicas for one run:

```bash
docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d \
  --scale app=4 --wait
```

### Sizing

Use these estimates as starting points. Test with your own traffic before setting capacity limits.

| Host | Replicas | Per replica (CPU / memory) | V8 heap | `DB_CONNECTION_LIMIT` | `SSE_MAX_CONNECTIONS` |
| --- | --- | --- | --- | --- | --- |
| 4 vCPU / 8 GB | 3 | 1.0 / 1536 MB | 768 MB | 10 (30 total) | 2000 (6000 total) |
| 16 vCPU / 32 GB | 4 | 3.0 / 5 GB | 3.5 GB | 15 (60 total) | 5000 (20000 total) |

The proxy is part of the host budget: `PROXY_CPUS=0.5` / `PROXY_MEMORY_LIMIT=512M`
on 4 vCPU/8 GB and `1.0` / `1G` on 16 vCPU/32 GB, with `PROXY_NOFILE=131072`.
`deploy/scale/nginx-main.conf` raises nginx to `worker_connections 65536` and
`worker_rlimit_nofile 131072`; the stock 1024-connection limit is too small for
the documented 6k/20k streams. `PROXY_NOFILE` is the container nofile limit; keep
it at least the nginx `worker_rlimit_nofile` (lower both on a host with a smaller
hard limit). Production uses 2–4 replicas; one is rollback-only.
Compose does not range-check `API_REPLICAS` (a direct `up` with 5 starts five;
`rollout.sh` rejects it), and the precedence is shell env → `.env` → default 3.

Keep `replicas × DB_CONNECTION_LIMIT + ~10 < POSTGRES_MAX_CONNECTIONS` with
headroom for migrations and the admin CLI. Raise `POSTGRES_SHARED_BUFFERS`,
`POSTGRES_WORK_MEM` and `POSTGRES_MAX_CONNECTIONS` on the larger host; beyond
about eight replicas, add PgBouncer rather than raising `max_connections`.

Set the values in `.env`; the overlay reads them:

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

`ulimits.nofile` is raised to 65 536 per replica. The V8 heap must stay below
the container memory limit (leave 300–500 MB for Node, Prisma and native
buffers).

### Shared Redis and limits

The Compose stack already sets `REDIS_URL`. With it, the global throttler
counters, the master-panel rate-limit value, board SSE fan-out, cache
invalidation and BullMQ jobs are shared by every replica. A single-replica
install without Redis still works with in-process limits and local fan-out; a
multi-replica install must keep Redis healthy. If configured Redis is
unreachable, readiness returns `503`, the limiter falls back to per-replica
counters, and cross-replica SSE stops until it recovers.

Redis does **not** make every guard cluster-wide. Cluster-wide: the global
per-principal throttler counters and live `THROTTLE_LIMIT` edits. Redis-shared
while healthy with a per-replica memory fallback: login backoff. Per replica
(N× effective ceiling): `BOARD_READ_CAP`, the panel per-user limit, explicit and
default API-token limits, agent session/board budgets and the board
command queue, public-share token/OG limits, the SSE instance/user/board caps
(anonymous share streams are capped per instance and board), presence, and the
TTL caches (cross-replica invalidation, TTL fallback). Keep per-replica values
conservative and treat the shared per-principal `THROTTLE_LIMIT` as the primary
fairness guard.

### Proxy, rollout and rollback

The bundled configs are `deploy/scale/nginx-main.conf`,
`deploy/scale/nginx.conf` and `deploy/scale/Caddyfile`. The nginx main config
raises `worker_connections` to 65 536 and `worker_rlimit_nofile` to 131 072
(the stock image's 1024 is too small for the documented streams); both proxies
use retry/passive-failure handling. SSE routes use 3600 s read/send timeouts, a
3600 s downstream `send_timeout` (the default 60 s would cut PAT streams during
their 0–6 s keep-alive jitter) and no buffering; ordinary API requests use 90 s
(covering the 60 s ready long-poll); uploads/downloads use the long timeout,
with a 3600 s `client_body_timeout` for slow bodies.
nginx caches content-hashed `/app/assets/` output for 7 days;
Caddy forwards static assets without an extra cache. `/healthz` proxies
the API readiness probe on both. Run the checks from the repository root.
They use temporary nginx, Caddy and Node.js containers for syntax and
proxy response checks. Tests requiring unavailable local images are skipped.

```bash
docker pull nginx:1.27-alpine && docker pull caddy:2-alpine && docker pull node:24-alpine
npm run deploy:test
```

To check cross-replica SSE on a Linux Docker host, use a disposable board.
Set `JANOSIK_TOKEN` and `JANOSIK_BOARD_ID` in your environment, then run
`node deploy/scale/smoke-sse.mjs`. The check creates and deletes a card.

Before switching replicas, complete the [backup](runbooks.md#backup)
and check the [migration prerequisites](#migration-prerequisites).
Keep traffic paused during the change. Check the exported `API_REPLICAS`
value. It overrides `.env` and can reduce the replica count. Unset it to use
`.env` or the default of 3. The rollout script uses only the two files below.
If you also use `compose.local.yml`, run the manual steps below with
`-f compose.local.yml` appended inside the `COMPOSE` string.

```bash
COMPOSE="docker compose -f docker-compose.yml -f docker-compose.scale.yml"

# The sequence below is also wrapped in deploy/scale/rollout.sh.
$COMPOSE pull
$COMPOSE up -d --wait --no-deps log-journal
$COMPOSE run --rm migrate                 # only if the release changes the schema
# If boards have no prefixes, complete the board key migration here with all writers stopped.
$COMPOSE up -d --no-deps app --wait       # replica count from API_REPLICAS/.env
$COMPOSE up -d --no-deps proxy --wait     # if proxy image/resources changed
$COMPOSE exec -T proxy nginx -s reload    # Caddy: caddy reload
curl -fsS http://localhost:3000/api/v1/health/ready
```

Plain Compose replaces the API service as a unit, so there can be a short window
with no API replica ready. The proxy retries another upstream and SSE reconnects
with `?since=`; this is not a zero-downtime rollout. Re-creating the proxy itself
(when its image/resources change) also has a brief public gap. Use Swarm or
Kubernetes if zero dropped requests is a hard requirement.

Roll back to **one replica behind the same proxy**:

```bash
$COMPOSE up -d --scale app=1 --wait proxy
$COMPOSE exec -T proxy nginx -s reload
```

Roll back to the **single-container install** (volumes survive):

```bash
$COMPOSE down
docker compose up -d --wait --no-deps log-journal
docker compose up -d --wait app
```

For a rollback, pause traffic and follow the
[recovery procedure](runbooks.md#upgrade-rollback). Restore the matching
image, configuration and data together. Keep the same Compose files for
the collector and proxy so they share the correct network settings.

**Multi-host limit.** The replicas share the local `janosik-uploads` Docker
volume. Replicas on different hosts need a shared POSIX filesystem for uploads
and a shared Redis/Postgres; object storage is not built in. Compose
healthchecks are not active load-balancer checks, so a replica that turns
unhealthy keeps receiving traffic until it is removed or the proxy is reloaded.

## Migration prerequisites

If the release changes master session storage or TOTP validation, schedule
downtime. Synchronize host clocks, pause master sign-ins and stop **all**
API replicas, including a single app. If any master uses TOTP, wait at least
**90 seconds** after the last replica stops, plus any remaining clock
difference between hosts. This covers the three accepted 30-second steps.

For large installations, allow time and disk space to build indexes. After
the final backup and before starting the API, you can build indexes for
retention, agent history and inbox notifications concurrently. With the
target Compose files and image in place, confirm that PostgreSQL is accepting
connections. Skip dependencies so the migration service cannot start early.

```bash
docker compose run --rm --no-deps --entrypoint node app scripts/db-indexes.cjs
```

Before starting the API, [reserve prefixes for existing boards](runbooks.md#board-keys)
if they have none. Apply migrations once. A [single app](runbooks.md#upgrade) runs them
at startup. For [multiple replicas](#proxy-rollout-and-rollback), run the
one-shot migration service. Resume traffic only after all replicas run the
same image and checks pass. If a master session fails to refresh, sign in again.

## First run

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

The CLI accepts three commands: `create`, `passwd` and `list`. Passwords are 8
to 100 characters and are never passed on the command line. Interactive runs
prompt twice with hidden input; non-interactive runs read the `ADMIN_PASSWORD`
environment variable instead.

### Connect MCP

The Compose stack already provides the API used by MCP. Create a personal key
under **Account → API keys** by choosing **Create key**. Then configure the
MCP client on the agent's
machine as described in [MCP and agents](mcp.md). For this local trial use
`JANOSIK_URL=http://localhost:3210` and `JANOSIK_APP_BASE=/app`. The MCP
process needs Node.js and network access to that URL; on another machine or in
a container, use a reachable HTTPS origin instead of `localhost`.

For many agents, start the shared gateway instead of one stdio process per
agent: `docker compose --profile mcp up -d`, then point clients at
`https://your-gateway/mcp` with their own `Authorization: Bearer jnk_…` header.
The gateway checks local admission (global and per-key caps — 50 by default —
plus per-IP/token initialize buckets and a negative cache) before validating
the key with the API. It keeps sessions **in memory**: restarting it drops
them, and multiple replicas need a session-affine proxy (or clients must
reconnect). Successful MCP POSTs are SSE streams and gateway errors are JSON,
so disable proxy buffering and set a read timeout above the longest tool call.
Defaults are a 500-session cap, a 2 GB memory limit and 2 CPUs. Compose sets
`stop_grace_period: 20s`; with plain Docker use `--stop-timeout 20` so the
10 s drain can finish. A large first-time swarm must also raise API
`THROTTLE_LIMIT` and `JANOSIK_MCP_HTTP_INIT_RATE_LIMIT`; see
[the MCP guide](mcp.md#shared-http-gateway-for-many-agents).

## Email (optional)

Without SMTP, password registration is limited to the first account
with `ALLOW_BOOTSTRAP_USER`. Configure email before opening registration.
To link OAuth, sign in with your password and open **Account → Security**.
Use the same email address with the provider.
Production logs omit message contents, including codes.

To send real mail, open **Settings → Email service** in the master panel, pick a
preset (Gmail, Yandex, Mail.ru, Brevo, SendGrid or custom SMTP), paste the
credentials and enable delivery. Gmail, Yandex and Mail.ru need an app
password with 2-step verification on, not your login password.

## Environment reference

The API reads its configuration from the process environment.
Compose reads `.env` for interpolation and passes only the settings mapped
in its service definitions. See [cache and Redis settings](#cache-and-redis-settings-in-compose).

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | One of `development`, `test`, `production`. The image sets `production`. |
| `PORT` | `3000` | HTTP port the API listens on. The container always listens on `3000`; compose publishes it. |
| `DATABASE_URL` | none (required) | PostgreSQL connection string used by Prisma. Compose builds it from `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB`. |
| `TEST_DATABASE_URL` | empty | Tests delete data. Set a disposable database distinct from `DATABASE_URL` in the shell or `backend/.env`. Use `NODE_ENV=test`. Check `backend/.env`, `backend/.env.test` and `backend/.env.local` for conflicting settings. Stop if the test URL is missing or values disagree. |
| `JWT_SECRET` | none (required) | Signs access tokens. At least 32 characters. Generate with `openssl rand -hex 32`. |
| `ACCESS_TOKEN_TTL` | `15m` | Access-token lifetime, a vercel/ms duration string. |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | Refresh-token lifetime in days. |
| `THROTTLE_LIMIT` | `300` | Global API rate limit, requests per minute per principal: the user, the API key, or the IP for anonymous calls. |
| `AGENT_SESSION_RATE_LIMIT` | `0` (auto) | Per-agent-session weighted units per minute (a batch costs its command count). `0` = `max(600, THROTTLE_LIMIT)`; otherwise at least `100`. |
| `AGENT_TOKEN_RATE_LIMIT` | `0` (auto) | Per-API-key agent weighted units per minute. `0` = `max(600, ceil(THROTTLE_LIMIT / 4))`; an explicit token `rateLimitPerMinute` is capped at this share. Pinned values are at least `100`. |
| `BOARD_RATE_LIMIT` | `0` (auto) | Per-board agent weighted-units safety ceiling shared by all agents on the board. `0` = `max(12000, 2 × THROTTLE_LIMIT)`. Size it for a larger swarm; token and session buckets provide fairness. Pinned values are at least `100`. |
| `AGENT_COMMAND_QUEUE_MS` | `1500` | How long a command over the board ceiling waits for enough tokens/queue capacity before `503` + `Retry-After`; `X-RateLimit-Queued-Ms` reports the total wait (`0` when the 64-queued-request/32-MiB serialized-JSON queue cap rejects immediately). Maximum `30000`. `0` answers immediately. |
| `BOARD_READ_CAP` / `BOARD_READ_QUEUE_MAX` | `16` / `256` | Full `GET /boards/:id` builds running at once **per API process** / waiting for a slot. Identical concurrent reads coalesce first; only distinct board/role/projection/content-coding groups compete. With N replicas the cluster cap is N × this value. The cap may exceed `DB_CONNECTION_LIMIT` (default 10): extra builds wait on the Prisma pool up to `BOARD_READ_WAIT_MS`, then answer `503 board_read_busy`. Set the cap at or below the pool to avoid pool waits. |
| `BOARD_READ_WAIT_MS` / `BOARD_READ_TIMEOUT_MS` | `10000` / `20000` | Maximum semaphore/pool wait / **one shared response deadline** (stamp + wait + build + encode) before `503 board_read_busy`/`board_read_timeout`. The timeout must exceed the wait and be at least `300` ms. Each stage gets only the remaining budget, so a conditional miss cannot take WAIT+TIMEOUT. `WAIT_MS=0` disables semaphore queueing and pool wait, while the conditional stamp and transaction still use the shared deadline. The read transaction gets `timeout` = remaining minus an encode margin and `maxWait=min(WAIT_MS,budget)` when `WAIT_MS>0` (`WAIT_MS=0` => 0), with a transaction slice reserved so `maxWait+timeout` stays within the deadline; P2010/57014, P2024/P2028 become 503, not 500. A query already sent is not cancelled but expires by that budget. |
| `BOARD_READ_RETRY_AFTER_SECONDS` | `2` | `Retry-After` advertised when a full board read is refused. |
| `BOARD_READ_COMPRESS_MIN_BYTES` | `1024` | Bodies below this stay uncompressed on `GET /boards/:id`; larger ones negotiate gzip/Brotli and always send `Vary: Accept-Encoding`. |
| `TRUST_PROXY` | `0` (unset in `.env.example`) | Trusted reverse-proxy hops. Set `1` behind one proxy; the scale overlay defaults to `1` when unset. Set `2` for an external TLS proxy in front of the Compose proxy. |
| `UPLOAD_DIR` | empty | Blob root for attachments and avatars. Empty means `backend/data/uploads`; a relative value anchors to the backend package, never the process working directory. |
| `STATIC_DIR` | empty | Built UI directory. Empty means API only. The image sets `/app/public`. Inline scripts here are allowed by CSP hashes computed at startup, so restart the API after rebuilding the UI. |
| `DOCS_BASE_URL` | empty | Optional HTTPS site root for help links. |
| `UI_BASE` | `/` | Sub-path the app is served from, used for OAuth redirects. The image sets `/app/`. |
| `ALLOW_PUBLIC_SHARES` | `true` | Master switch for public read-only share links. `false` also blocks creating new links (and the Share dialog hides), not only token resolution; the public share API answers `404`. |
| `ALLOW_REGISTRATION` | `true` | Allow password sign-up when SMTP or one-time bootstrap is available. Set `false` for a private instance. The container logs a warning at start while it is `true`. |
| `ALLOW_BOOTSTRAP_USER` | `false` | One-time bootstrap without SMTP: allows exactly the first account and auto-verifies it. Inert once a user exists; set `false` after setup. The local installer enables it. |
| `COOKIE_SECURE` | `true` (compose default) | Force the `Secure` cookie attribute. Keep `true` behind HTTPS; set `false` only for a plain-HTTP trial (the app then refuses to boot with it on). Choices are empty (auto: on in production), `true`, `false`. |
| `PURGE_AFTER_DAYS` | `30` | Delete soft-deleted rows older than this many days. Used when the panel has no retention setting. |
| `UNVERIFIED_ACCOUNT_TTL_DAYS` | `14` | Release the unique e-mail address of an abandoned, never-verified registration after this many days. The sweep skips accounts that accepted a board membership or wrote content. |
| `MAX_BOARDS_PER_USER` | `0` | Server-mode board cap per account. `0` = unlimited (the product default); a positive value is an operator safety cap. Local/offline mode keeps its own 10-board localStorage guard. |
| `AUDIT_RETENTION_DAYS` | `365` | Delete master audit-log rows older than this many days (accountability keeps a longer window). |
| `DB_CONNECTION_LIMIT` | `10` | Prisma pool size per API process. Keep `replicas × this` under `POSTGRES_MAX_CONNECTIONS`. |
| `SLOW_QUERY_MS` | `200` | Prisma queries at or above this duration are logged with the request id. `0` disables it. |
| `NODE_OPTIONS` | `--max-old-space-size=1024` | Node heap ceiling for the API process. Bounds memory so a live-stream surge triggers GC instead of the container OOM-killer. Raise it on a bigger host. |
| `SHARE_AGGREGATE_CACHE_MS` | `2000` | Live-share aggregate cache window. Each process stores up to 64 board aggregates by count and evicts the least recently used at capacity. Memory depends on board size. A changed board `seq` invalidates the entry. `0` disables storage. Up to 64 distinct rebuilds can run concurrently per process. A new rebuild at capacity returns `503`. |
| `ADMIN_METRICS_CACHE_MS` | `5000` | Master `/api/v1/admin/metrics` cache window (dropped on any moderation action). `0` disables. |
| `AUTH_CACHE_TTL_MS` | `15000` | PAT-by-sha256 resolution cache. Writes/SSE bypass it; revoke/pause invalidate it through the realtime bus. Keep it in the 10–30 s band; `0` disables. Bounded by `AUTH_CACHE_MAX_ENTRIES` (`5000`). |
| `MEMBERSHIP_CACHE_TTL_MS` | `30000` | `(user, board)` membership cache for reads and the SSE keep-alive. Writes/SSE bypass it; role/removal events invalidate it. `0` disables. Bounded by `MEMBERSHIP_CACHE_MAX_ENTRIES` (`10000`). |
| `FEATURE_FLAG_CACHE_MS` | `30000` | Raw feature-flag row cache; a flag update invalidates it on every node. `0` disables. Bounded by `FEATURE_FLAG_CACHE_MAX_ENTRIES` (`64`). |
| `BOARD_AGGREGATE_CACHE_ENTRIES` / `BOARD_AGGREGATE_CACHE_BYTES` | `32` / `33554432` (32 MiB) | Each API process caches full boards for commands, plans, approvals and `GET /boards/:id`. Entries must match `Board.aggregateRevision`. The least recently used entry is evicted when either limit is reached. The size estimate uses UTF-8 JSON bytes plus 256 bytes per entry. A board larger than the budget bypasses the cache. Set either limit to `0` to disable caching. |
| `POSTGRES_SHARED_BUFFERS` | `256MB` | `shared_buffers` of the bundled Postgres container. |
| `POSTGRES_WORK_MEM` | `8MB` | `work_mem` of the bundled Postgres container. |
| `POSTGRES_MAX_CONNECTIONS` | `100` | `max_connections` of the bundled Postgres container. |
| `SHARE_RATE_LIMIT` | `240` | Public share requests per minute, per token. |
| `SHARE_OG_RATE_LIMIT` | `60` | Public share OG preview requests per minute, per token. |
| `SMTP_HOST` | empty | SMTP host for the environment transport. You can also configure SMTP in the master console. |
| `SMTP_PORT` | `587` | SMTP port. |
| `SMTP_SECURE` | `false` | Implicit TLS. Use `true` for port 465. |
| `SMTP_USER` | empty | SMTP user. |
| `SMTP_PASS` | empty | SMTP password. |
| `SMTP_FROM` | `Janosik <no-reply@janosik.local>` | From header for outgoing mail. |
| `REDIS_URL` | empty in Node.js, `redis://redis:6379` in Compose | Shared BullMQ queues, event fan-out, cache invalidation and rate-limit counters. A single Node.js process without Redis uses local queues and counters. An empty value in Compose’s `.env` keeps Redis enabled. |
| `QUEUES_DASHBOARD` | `false` | Mount the Bull Board queue dashboard at `/api/v1/admin/queues`. Owner only. |
| `SETTINGS_SECRET` | empty | Encrypts credentials saved from the master panel. Derived from `JWT_SECRET` when unset. |
| `PUBLIC_ORIGIN` | `http://localhost:5173` | Public base URL of the UI. Builds OAuth callback URLs. Compose defaults it to `http://localhost:3000`. |

The compose file also reads variables that the API does not validate:

| Variable | Default | Notes |
| --- | --- | --- |
| `POSTGRES_USER` | `janosik` in `.env.example` | Database user, created on first `up`. |
| `POSTGRES_PASSWORD` | `change-me` in `.env.example` (required) | Database password. Pick a strong one: the container refuses to start while it is `change-me`. |
| `POSTGRES_DB` | `janosik` in `.env.example` | Database name. |
| `JANOSIK_TAG` | `latest` | Image tag to run. Use the same release tag as the Compose file. |
| `API_REPLICAS` | `3` | Replica count for the `docker-compose.scale.yml` overlay; `--scale app=N` overrides it for one run. |
| `API_CPUS` / `API_MEMORY_LIMIT` | `1.0` / `1536M` | Per-replica CPU and memory ceilings in the scale overlay. Keep the V8 heap below the memory limit. |
| `API_NOFILE` | `65536` | Per-replica `ulimits.nofile`. |
| `PROXY_CPUS` / `PROXY_MEMORY_LIMIT` | `0.5` / `512M` | Proxy CPU/memory ceilings; use `1.0` / `1G` on 16 vCPU/32 GB. |
| `PROXY_NOFILE` | `131072` | Proxy `ulimits.nofile` for client + upstream SSE connections. |
| `JANOSIK_PROXY_IMAGE` | `nginx:1.27-alpine` | Proxy image for the scale overlay; set `caddy:2-alpine` to use the bundled Caddyfile. |
| `MIGRATE_ON_BOOT` | `true` | Entrypoint applies `prisma migrate deploy` before the API. The scale overlay sets it to `false` and runs the one-shot `migrate` service instead. |

Configure OAuth sign-in (Google and Yandex) in the master panel. If you
already use a password and have confirmed your email, follow the
[account guide to link the provider](user-guide/account.md#security).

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

## Install Docker by operating system

Two ways to run Janosik on your own machine:

| Feature | Docker (recommended) | From source (development) |
| --- | --- | --- |
| What it is | Prebuilt container: whole app plus PostgreSQL and Redis | UI and API development servers with PostgreSQL |
| You need | Docker with Compose v2, curl, OpenSSL | Git, Node.js 22.17+, npm, Docker with Compose v2, OpenSSL |
| Best for | Running Janosik, including self-hosting | Developing Janosik |

### macOS

Install and start Docker Desktop (Intel or Apple Silicon), or use Colima with
Docker and Compose. In Terminal, follow the [local installer](#trial-on-a-lan-or-localhost).
The published image supports both `amd64` and `arm64`.

### Windows 11

1. Install WSL2 and a Linux distribution (for example Ubuntu) from an
   administrator PowerShell using `wsl --install`. Restart if prompted.
2. Install and start Docker Desktop. Enable its WSL2 engine and WSL integration
   for your distribution.
3. Open the Ubuntu terminal, ensure `curl` and `openssl` are installed, and run
   the [local installer](#trial-on-a-lan-or-localhost) there. Keep the install
   directory inside the WSL filesystem (for example `~/janosik`).

The installer is a Bash script; do not run it directly in PowerShell.

### Linux

Install and start Docker Engine and the Compose v2 plugin. Make sure your user
can run Docker, and install `curl` and OpenSSL. Then run the
[local installer](#trial-on-a-lan-or-localhost). Docker's official installation
instructions for your distribution are at [docs.docker.com/engine/install](https://docs.docker.com/engine/install/).

### From source, all platforms

Use Node.js **24** as specified in `.nvmrc`. Run these commands in Bash
(on Windows, use Ubuntu in WSL2). Keep an existing checkout and its
`backend/.env`. For a new checkout, start with the following commands.

```bash
git clone https://github.com/VitalyTolstik/janosik.git
cd janosik
```

From the repository root, install dependencies and prepare the API configuration.

```bash
npm ci
test -e backend/.env || (umask 077 && cp backend/.env.example backend/.env)
```

On first setup, set `JWT_SECRET` in `backend/.env` to the output of
`openssl rand -hex 32`. Keep existing secrets when reusing the file.
Check that `DATABASE_URL` points to the development database. The development
stack binds PostgreSQL to `127.0.0.1:5433` and Redis to `127.0.0.1:6379`.
Keep both ports local.

```bash
docker compose --env-file backend/.env -f backend/docker-compose.yml up -d --wait
npm run prisma:deploy -w backend
npm run build:backend
npm run start -w backend
```

Leave the API running on `3000`. In a second terminal at the repository root,
run `npm run dev` to start the UI. Vite proxies `/api` to the API.

With the default `backend/.env.example` configuration (no SMTP or bootstrap),
self-service password registration is unavailable. From the repository root
run `npm run admin:create -w backend -- --email me@example.com` to create the
first master. Sign in at `http://localhost:5173/admin` (the Vite dev URL), go to
**Users → Create user**, and open the user's details to **Verify email** for
an address you control. Then sign in with the board account at
`http://localhost:5173/`.

To test self-service registration locally, see [Email service](admin/settings.md)
and [Runbooks](runbooks.md). A local sandbox is Mailpit:

```bash
docker run -d --name janosik-mailpit --restart unless-stopped \
  -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
# SMTP localhost:1025, web inbox http://localhost:8025
```

To build the stack described here from source, configure a fresh checkout with
its own `.env` as in the manual setup above. Run `docker build -t janosik-local:dev .`
from the repository root. Set `JANOSIK_IMAGE=janosik-local` and `JANOSIK_TAG=dev`
in that file and run `docker compose up -d --wait`. The app and journal use
the same image. Leave the optional MCP gateway profile off for this example.

## Split deployment (app and site on different hosts)

Janosik needs no marketing host. If the installed Compose file forwards `DOCS_BASE_URL` to the app, set `DOCS_BASE_URL=https://help.example.org/` in the instance's `.env` and run `docker compose up -d --force-recreate app`. Use the site root including any path prefix, without `/docs/` or a language. Reload the browser. Clear the variable and recreate the service to hide the links.

On the documentation host, build with `SITE_URL` and optionally `SITE_BASE`. To offer sign-in and registration, set `PUBLIC_APP_URL=https://boards.example.org/app/` during the site build. Leave it empty to offer installation instructions instead.

### Serve the frontends with nginx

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
include and UI together on each release.
The independent documentation host supplies its own headers.
See [Upgrade rollback](runbooks.md#upgrade-rollback).

## Data locations

| Data | Where |
| --- | --- |
| Database | Docker volume `janosik-pgdata` |
| Redis | Docker volume `janosik-redisdata` |
| Attachments and avatars | Docker volume `janosik-uploads` |
| SQLite journal segments and `retention.json` | Docker volume `janosik-journal` |
| Journal credentials | Separate volumes `janosik-journal-write`, `janosik-journal-mcp`, `janosik-journal-read`, `janosik-journal-manage` |
| Configuration | `.env` next to `docker-compose.yml` |

By default, Compose prefixes these volume names with the project name.

### Command log retention

The board command log is stored in monthly PostgreSQL partitions
(`Command_YYYYMM`). Maintenance keeps the previous, current and next three
months available and drops whole months older than the retention window
(30 days by default, `PURGE_AFTER_DAYS` or the master-panel setting). The
command-specific sweep budget is 1M rows per table per hourly run (24M/day);
if the scheduler is paused, the effective window grows. Because partitions are
monthly, the live window is effectively 30–60 days; budget ~2× the nominal
rows/storage. A busy agent swarm can
write tens of commands per second; read the `commandLog` field of
`GET /api/v1/admin/observability` (not rendered on the current admin page) for
partition size, dead tuples and vacuum times. `defaultRows` is an exact count
and should stay at zero. The `registry` block covers the unpartitioned
`CommandKey` table; it is drained in bounded orphan sweeps, so watch its dead
tuples and autovacuum. On a large registry, reserve space for index creation
and the PostgreSQL write-ahead log. Schedule `ensure-command-key-index`
during a low-traffic window.

Backups, restores and upgrades live in
[Operations runbooks](runbooks.md). Report vulnerabilities privately; see
[Security](security.md).
