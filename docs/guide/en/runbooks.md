# Operations runbooks

Run these commands in Bash on Linux from the Compose installation directory.
You need Docker Compose, `tar` and `sha256sum`. If you use extra Compose
files, supply all `-f` options in order on every command. Before an upgrade,
read the [upgrade checklist](upgrade-checklist.md).

Check `docker compose config --services`. These procedures assume
`app`, `postgres`, `redis` and `log-journal`. If your installation has never
included a collector, follow “Upgrading an installation without a journal”
in `docs/runbooks.md` from the target source archive. Use the installed
version for backup and restore, then follow [Upgrade](#upgrade) below.

## Backup

Schedule and verify server backups yourself. Board and account exports omit
uploads. These commands assume one app container, the bundled PostgreSQL 16
and local volumes. For multiple replicas, stop **all** writers and use a
single stopped app container for the shared uploads. Arrange a consistent
snapshot of any external storage with its operator.

1. Record the release, Compose project name, volume names and image IDs.
   Save the exact images with `docker image save`, including PostgreSQL, Redis
   and the archive helper `alpine:3.20`. If needed, get the helper in advance
   with `docker pull alpine:3.20`. Keep custom Compose files, proxy settings
   and secrets, including any separate `SETTINGS_SECRET`. Save the four
   journal credentials securely or let the collector issue a fresh set
   in an isolated stack.
2. Set `BACKUP` to a new absolute directory on encrypted backup storage.
   Allow space for the database, uploads, journal, images and a working copy.
   Schedule downtime, pause agents and incoming traffic and drain the queues.
   Record unfinished jobs and plan how to handle them. This procedure omits
   Redis queues. Jobs can be lost or repeated on restore.
3. Stop external writers and workers. If you use the MCP gateway, run
   `docker compose --profile mcp stop mcp`. Stop the app, then the collector
   as shown below. PostgreSQL holds checkpoints and pending deliveries.
   Copy all SQLite segments and `retention.json` in the same paused interval.

```bash
set -euo pipefail
umask 077
: "${BACKUP:?Choose a new absolute backup path}"
[[ "$BACKUP" == /* ]] || exit 1
mkdir -m 700 "$BACKUP"
cp .env docker-compose.yml "$BACKUP/"
docker compose ls > "$BACKUP/projects.txt"
docker compose images > "$BACKUP/images.txt"
docker image inspect alpine:3.20 >/dev/null
# For multiple replicas, set app_id to the ID of one stopped app container instead.
app_id=$(docker compose ps -aq app)
collector_id=$(docker compose ps -aq log-journal)
[[ "$app_id" =~ ^[[:xdigit:]]+$ && "$collector_id" =~ ^[[:xdigit:]]+$ ]] || exit 1
docker compose stop app
docker compose stop log-journal
docker compose exec -T postgres sh -ec \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$BACKUP/postgres.sql"
docker run --rm --volumes-from "$app_id:ro" alpine:3.20 \
  tar czf - -C /data/uploads . > "$BACKUP/uploads.tar.gz"
docker run --rm --volumes-from "$collector_id:ro" alpine:3.20 \
  tar czf - -C /data/journal . > "$BACKUP/journal.tar.gz"
test -s "$BACKUP/postgres.sql"
tar tzf "$BACKUP/uploads.tar.gz" >/dev/null
tar tzf "$BACKUP/journal.tar.gz" >/dev/null
(cd "$BACKUP" && sha256sum .env docker-compose.yml postgres.sql *.tar.gz > SHA256SUMS)
```

If a command fails, keep writers stopped, resolve the error and repeat the
entire backup in a new directory. Keep an encrypted off-host copy.
Verify the set with a [restore drill](#restore-drill).

- **Routine backup.** Run `docker compose start log-journal`. Wait for a
  healthy collector, then run `docker compose start app`. Check
  `/api/v1/health/ready` before restarting MCP and reopening ingress.
- **Final backup before an upgrade.** Keep writers, the collector and MCP
  stopped and traffic paused. Continue with the [upgrade](#upgrade) only
  after checking the complete set.

## Restore

Restore into an **empty stack on a separate host or VM**. Keep the original
instance and backup intact. Block outbound mail, webhooks, OAuth and access
to production services. A copied database can contain working credentials.

1. Load the archived images with `docker image load`, including `alpine:3.20`.
   Check the image IDs against the recorded set. Set `BACKUP` to the absolute
   path of the backup and run `(cd "$BACKUP" && sha256sum -c SHA256SUMS)`.
   Copy `.env` and the matching `docker-compose.yml` to a new directory.
2. Work from that directory. Set a **new** `COMPOSE_PROJECT_NAME` in the
   copy of `.env`. Choose `APP_BIND_ADDRESS=127.0.0.1`, a free `PORT` and an
   isolated `PUBLIC_ORIGIN`. For a local HTTP drill only, use `PORT=3210`,
   `PUBLIC_ORIGIN=http://localhost:3210` and `COOKIE_SECURE=false`.
3. Review shell variables and overrides. Run `docker compose config --quiet`
   and privately check the actual volume names and connections. Stop if the
   stack could reach production data or queues. Use an empty database, fresh
   Redis and new volumes for uploads, journal and credentials.
4. Create containers without starting writers. Load the database, uploads
   and journal, then start the collector before the app.

```bash
set -euo pipefail
: "${BACKUP:?Set the absolute backup path}"
(cd "$BACKUP" && sha256sum -c SHA256SUMS)
docker compose up -d --wait postgres redis
docker compose create --no-recreate app log-journal
docker compose exec -T postgres sh -ec \
  'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$BACKUP/postgres.sql"
docker run --rm -i --volumes-from "$(docker compose ps -aq app)" alpine:3.20 \
  sh -ec 'test -z "$(ls -A /data/uploads)" && tar xzf - -C /data/uploads' < "$BACKUP/uploads.tar.gz"
docker run --rm -i --volumes-from "$(docker compose ps -aq log-journal)" alpine:3.20 \
  sh -ec 'test -z "$(ls -A /data/journal)" && tar xzf - -C /data/journal' < "$BACKUP/journal.tar.gz"
docker compose up -d --wait --no-deps log-journal
docker compose up -d --wait app
```

On failure, isolate the failed copy, fix the cause and retry with new empty
volumes. Never mix SQLite segments from different sets. If the checkpoint
does not match the retained entries, the reader rescans available history and
flags it as incomplete. Check the backup before trusting that history.

## Restore drill

Follow [Restore](#restore) with external services blocked. Check readiness,
sign-in, known boards and cards, attachments and avatars. Compare the journal
retention limit, a known incident and pending deliveries with the original
records. Test agents on a disposable board. Confirm no production writes or
outgoing notifications occurred. Record the backup ID, image version, operator,
duration and result. Protect and retire the test copy under your data policy.

## Upgrade rollback

Stop ingress, MCP and all writers. Record the failure and preserve a separate
copy of the failed deployment's data. Agree how to handle writes made after
the backup. Those writes will be missing from the restored copy.
If a migration makes compatibility uncertain, [restore](#restore) the
**database, uploads and journal together** with the exact image, secrets
and configuration from the pre-upgrade set. Verify the replacement in
isolation before routing traffic to it. Keep the failed stack isolated.

## Service logs

Open **Master panel → Settings → Observability → Logs**. For a failed
browser request, take `X-Request-Id` from the response headers in the
Network tab of developer tools. The public error page can omit it.
If you cannot reproduce the error, use the time, operation and entity
to narrow the [journal search](admin/monitoring.md).
Share the identifier alone. Headers and request bodies may contain credentials.

Compose keeps `log-journal` private. Its `janosik-journal` volume stores up
to ten SQLite segments, including the active file. The default limit per
file is 100 MiB. An instance owner can choose 100–1,000 MiB in steps of
100 MiB. Lowering the budget may evict entire older segments. Back up
the full volume including `retention.json` before changing retention.

The API can keep responding during a collector outage. A delivery warning
means records may be missing. Check `docker compose ps log-journal` and
`docker compose logs app log-journal` before deciding to restart the collector.

## Board keys

Before starting the target API, check whether existing boards have reserved
card key prefixes. If they do not, keep all writers stopped, including
imports, MCP and every API replica. Follow “Board key migration” in the
target release's `docs/runbooks.md`. Apply the schema once, save the board
snapshot, reserve and verify prefixes, then backfill keys. On a scaled
installation, use the migration job for the schema step. Stop if the snapshot
changes or the final dry run reports any remaining cards.

## Upgrade

These commands cover one app container. For multiple replicas, see
[proxy and rollout](self-hosting.md#proxy-rollout-and-rollback).

1. Follow the [upgrade checklist](upgrade-checklist.md). Rehearse on an
   isolated restore. Save the exact running images before pulling candidates.
   Stage and validate `compose.next.yml` and `.env.next` next to the installed
   files. If using the gateway, pull its candidate too.

   ```bash
   docker compose --env-file .env.next -f compose.next.yml --profile mcp pull mcp
   ```

2. Pause writers and complete the [final backup](#backup) **with the installed
   files in place**. Keep traffic paused. Check the set and make sure the
   recorded configuration matches the running version.
3. Install `compose.next.yml` as `docker-compose.yml` and `.env.next` as `.env`.
   Recheck [migration prerequisites](self-hosting.md#migration-prerequisites).
   For boards without prefixes, complete the [board key migration](#board-keys) first.
   Start the collector, then the app. A single app checks migrations on startup.

   ```bash
   docker compose config --quiet
   docker compose up -d --wait --no-deps log-journal
   docker compose up -d --wait app
   docker compose ps
   ```

4. If using the MCP gateway, start it and check readiness inside the container.

   ```bash
   docker compose --profile mcp up -d --wait mcp
   docker compose --profile mcp exec -T mcp node -e "fetch('http://127.0.0.1:8080/ready').then(r=>process.exit(r.ok?0:1))"
   ```

5. Complete the [verification checks](upgrade-checklist.md#verify-the-change)
   before reopening traffic. If any check fails, keep writes paused and follow
   [Upgrade rollback](#upgrade-rollback).

## Monitoring

### Health endpoints

`GET /api/v1/health` is the **liveness** probe: it always answers `200` and
touches neither the database nor Redis, so an orchestrator can restart a stuck
process on it.

`GET /api/v1/health/ready` is the **readiness** probe: it checks the database
(and Redis when configured) and answers `503` when a dependency is down. The
result is cached for a couple of seconds, so probe traffic cannot amplify onto
the connection pool. Both are exempt from the global rate limit.

```bash
curl -fsS http://localhost:3000/api/v1/health/ready
```

The response has three fields:

| Field | Values |
| --- | --- |
| `status` | `ok` or `error` |
| `db` | `up` or `down` |
| `redis` | `up`, `down` or `disabled` |

A healthy instance answers `200` with `{"status":"ok","db":"up","redis":"up"}`.
`redis` is `disabled` when no `REDIS_URL` is configured. A failed database ping
answers `503` with `{"status":"error","db":"down","redis":"..."}`. A configured
but unreachable Redis also answers `503` with
`{"status":"error","db":"up","redis":"down"}`. The [API reference](api/index.md)
documents the same shape.

### Admin observability page

The master panel has an observability page at `/app/admin/settings?tab=observability`. It loads
a single read-only snapshot:

| Field | Value |
| --- | --- |
| `version` | backend package version |
| `nodeEnv` | `NODE_ENV` |
| `uptimeSec` | process uptime in seconds |
| `deploy.startedAt` | process start time |
| `deploy.commit` | build commit, or `null` |
| `database.sizePretty` | database size |
| `database.tables` | the twelve largest tables with row counts and sizes |
| `jobs.transcode` | pending, done and failed transcodes |
| `jobs.demo` | demo board running state and board id |
| `jobs.realtime` | open SSE streams, active boards, presence sessions, slow stream drops and minute samples |
| `jobs.queues` | per-queue pending, processed and failed counters, with the backend (`redis` or `memory`) |
| `health` | database, realtime and maintenance checks |

Every field degrades gracefully when a subsystem is unavailable.

**SSE connections** shows open streams for boards, public links and inboxes
on the API process that served the snapshot. One person can have several
streams. Use **Refresh** to see a new reading. The chart appears after two
one-minute samples and covers up to one hour. Select a point or use the arrow
keys to read a count. A restart resets the history and slow stream drop count.

In **Logs**, expand a browser error to see its version and build when available.
Compare builds for uncaught JavaScript errors and unhandled promise rejections.
The browser omits the thrown value, message, stack trace and URL.

### Logs

```bash
docker compose logs -f app        # follow
docker compose logs --tail=200 app
```

## Scaling

One small host serves a normal team. Two knobs matter as you grow, both with
safe defaults:

- **Live streams.** Each open board (and public share) holds one SSE connection
  (~0.1–0.17 MB). Past a cap the instance refuses new streams with `503` +
  `Retry-After` instead of exhausting memory. While streams are open, the API
  logs the active connection count once a minute. Tune with `SSE_MAX_CONNECTIONS` (per instance,
  default `5000`), `SSE_MAX_PER_USER` (default `32`) and `SSE_MAX_PER_BOARD`
  (default `0` = unlimited). `0` means unlimited for each. Board events are
  serialized once and fanned out as one buffer for authenticated member
  streams (public share SSE still uses Nest's per-subscriber writer); a stream
  that stops draining is closed after the soft `SSE_MAX_BUFFER_BYTES` (default
  `128 KiB`; the already-accepted frame is extra and `0` means no queue),
  `SSE_SLOW_CLOSE_MS` (default `60 s`; `0` disables only this timer) or the
  5 s batch-burst guard, then resumes from `?since=`. The hard guard is
  16 MiB, or 2x the soft bound when it is above 8 MiB. Live and replayed
  command frames are shared Buffers (command cache up to 32 MiB); the guard
  bounds queue references, not per-subscriber copies. Catch-up first runs a
  `LIMIT max+1` count and a 20-row logical `octet_length` sample (bounded
  detoast, 1.25 variance factor), reads accepted deltas in 10-row pages and
  shares a 32 MiB / 6-slot budget held until the sequencer emitted the
  entries; excess or oversized reconnects answer `resync`. `SSE_MAX_BUFFER_BYTES=0` affects only the blocked queue.
  The compose file forwards both limits.
- **Heap.** `NODE_OPTIONS=--max-old-space-size=…` (default `1024`) caps V8's old
  space so a surge triggers GC instead of the container OOM-killer.

**Multiple nodes.** With Redis configured the board fan-out is already
cross-node and queue workers spread across replicas, so you can run several API
replicas behind a load balancer: drop the host `ports:` mapping and let the
balancer reach the replicas on the container network, and set `TRUST_PROXY=1`.
Keep `DB_CONNECTION_LIMIT` × replicas under `POSTGRES_MAX_CONNECTIONS`. Presence
(the list of people on a board) is stored per node for now, so it can differ
between nodes. A single node is usually sufficient for a small team.

## Troubleshooting

**The app container restarts in a loop and logs `api_start_failed`.** Run
`docker compose logs --tail=200 app`. One possible cause in production is a
`PUBLIC_ORIGIN` without HTTPS while `COOKIE_SECURE` is `true` or unset. Check
the environment against the [HTTP startup check](security.md#boot-guard-on-http).
Serve over HTTPS. For a trusted local HTTP trial, explicitly set
`COOKIE_SECURE=false` and restart.

**Login works, then you are bounced to the sign-in screen after about 15
minutes.** Check whether the browser receives and returns the refresh cookie.
With `COOKIE_SECURE=true`, or when it is unset in production, use HTTPS for
the public URL. Verify `PUBLIC_ORIGIN` and the TLS setup at your reverse proxy.

**Realtime edits do not appear in another browser.** A proxy is buffering the
SSE stream. Ensure it forwards to `127.0.0.1:3000` (the API sends
`X-Accel-Buffering: no`), and for nginx add `proxy_buffering off`.

**Rate limits or the audit log show the proxy's IP.** Set `TRUST_PROXY=1`, and
make sure the proxy sends `X-Forwarded-For`.

**Emails never arrive.** In [Email service](admin/settings.md), check
the delivery status and send a test email. If delivery is off, configure SMTP
and enable it first. Server logs omit email contents and verification codes.

**`docker compose up` fails with `set JWT_SECRET`.**
Compose did not receive a value for `JWT_SECRET`. Check the installation
directory, `.env` and shell overrides. For a new installation, set it to the
output of `openssl rand -hex 32`. For an existing installation, recover the
original secret from a protected backup. Preserve the rest of the configuration.

**The app container exits with
`POSTGRES_PASSWORD is still the example value 'change-me'`.**
For a fresh database, set `POSTGRES_PASSWORD` to the output of a separate
`openssl rand -hex 32` call. If the database was already initialized with the
example password, change it in PostgreSQL first. Open the console in the
running database container.

```bash
docker compose exec postgres sh -ec 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

At the `psql` prompt, enter `\password`, type the new password twice and
exit with `\q`. Set `POSTGRES_PASSWORD` in `.env` to the same value and run
`docker compose up -d`. This keeps the password out of shell history.

**Attachments or board imports fail with `413` behind nginx.** nginx refuses
bodies over 1 MB by default. Add `client_max_body_size 30m;` to the server
block (see [Self-hosting](self-hosting.md#put-tls-in-front)) and reload nginx.

**After rebuilding the frontend from source, the browser console reports a
blocked inline script.** The API allows inline scripts by hashes it computes
at startup. Restart the API after every frontend rebuild. The container image
does this on every deploy.

**Sign-in answers "Too many failed sign-in attempts".** The address is in
login backoff after five or more wrong passwords. Wait for the time shown (at
most 15 minutes); the lock clears on the next successful sign-in.

## Security checklist

- Served over HTTPS, with `COOKIE_SECURE=true`.
- Strong, unique `JWT_SECRET` and `POSTGRES_PASSWORD` (never the example
  `change-me`, which the container refuses).
- `ALLOW_REGISTRATION=false` once your account exists.
- Reverse proxy in front, `TRUST_PROXY=1`.
- Only `80` and `443` exposed; the database and Redis stay internal.
- Back up PostgreSQL, uploads and all journal files, including `retention.json`. Test restoration regularly.
- Apply security fixes using the [upgrade procedure](#upgrade).

See [Security](security.md) for the controls the server implements. Report
vulnerabilities privately, never in a public issue.
