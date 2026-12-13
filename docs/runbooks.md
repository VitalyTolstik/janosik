# Janosik operations and recovery

Keep this file, [SELF-HOSTING.md](SELF-HOSTING.md), [the journal guide](local-log-journal.md)
and [the agent checklist](agent-launch.md) ([Русский](agent-launch.ru.md)) with every
installation. Download the matching product source archive and images while
online. Recovery uses local files, Docker Compose, Bash and the bundled
PostgreSQL 16. The installer only initializes a new directory.

## Backup

These commands assume a single app and the bundled database, uploads and log
collector. Run them in the installation directory. For scaled deployments
stop all replicas, external writers and gateways first, then use one stopped
app container for the shared uploads volume. For external storage arrange
a consistent snapshot with its operator.

1. Choose a maintenance window. Pause agents and ingress. Drain queues and
   record any in-flight mail, exports and media jobs. Plan how to reconcile
   work on restore. This procedure uses a fresh Redis for a recovery drill.
   Never attach a restored instance to production Redis.
2. Record the Compose project name, custom overrides, image digests, mounted
   volumes, release tag and configuration. Store the exact images and a tar
   helper locally for offline use. The backup needs enough space for images,
   SQL, all uploads, the complete rotating journal and working space. Use
   encrypted storage and restrict access. Preserve the operator secrets,
   including any separate `SETTINGS_SECRET`.
3. Set `BACKUP` to a new absolute directory on the backup disk. Before
   stopping writers, verify the helper image is available. If using the
   optional MCP gateway, stop it with `docker compose --profile mcp stop mcp`.
   Stop the collector last. PostgreSQL holds checkpoints and pending deliveries.
   SQLite holds the event detail and `retention.json` holds retention settings.
   Save all three data sets from the same paused interval.

```bash
set -euo pipefail
umask 077
: "${BACKUP:?Choose a new absolute backup path}"
mkdir -m 700 "$BACKUP"
cp .env docker-compose.yml "$BACKUP/"
docker compose ls > "$BACKUP/projects.txt"
docker compose images > "$BACKUP/images.txt"
docker image inspect alpine:3.20 >/dev/null
app_id=$(docker compose ps -q app)
collector_id=$(docker compose ps -q log-journal)
test -n "$app_id" && test -n "$collector_id" || exit 1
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

For an installation predating `log-journal`, omit collector-specific steps and
archive checks. Preserve custom proxy files and overrides separately. Archive
the exact image references from the running stack with `docker image save`,
including the PostgreSQL, Redis and helper images. Verify the digest or image
ID matches the running container before accepting a mutable tag. Protect
the four journal credentials separately or let a new isolated stack issue
a fresh coordinated set. [Credential rotation](local-log-journal.md#collector-access-and-credential-rotation)
covers custom mounts.

If any command fails, keep writers stopped and repeat the entire backup
into a new directory. For routine backups, restart the collector, app,
MCP and ingress in that order. For an upgrade, keep traffic paused.
Retain an encrypted off-host copy. A board or account export omits uploaded
files. A backup is only verified after a restore drill.

## Restore drill

Use a separate host or VM with outbound mail, webhooks and external services
blocked. Retain the source backup unchanged. Load archived images with
`docker image load`. Restore to a new directory and empty volumes. Copy
`.env` and the matching `docker-compose.yml` there and give the copy a
**new** `COMPOSE_PROJECT_NAME`. Set a free port, loopback bind and an
isolated origin. Check overrides, external volumes and inherited shell
variables before running Compose. Confirm `docker compose config --quiet`
passes and inspect the target volume names privately. Stop on any connection
to the production network, data or queues.

The following commands target an **empty** PostgreSQL database and two new
volumes. Keep `BACKUP` set to the absolute path of the original set.
`docker compose create` allocates containers without starting writers.

```bash
set -euo pipefail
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

If a restore fails, leave that copy isolated. Correct the cause and retry
on new empty volumes. Never overlay SQLite segments from different backups.
Check readiness and the UI, sign in, open a board, download a known attachment,
inspect the journal and compare dates and record counts. Check agents on a
disposable board. Record the release, backup ID, recovery time and result.
Do not enable outgoing integrations during a drill.

## Upgrade

1. Read the release notes and [migration prerequisites](SELF-HOSTING.md#upgrade)
   first, including the master session maintenance window. Rehearse on an
   isolated restore. Preserve the previous image, overrides and backup set.
   Stop on failed checks, unverified backup or insufficient storage.
2. Download the Compose file from the target tag as `compose.next.yml` and
   copy the current `.env` to a protected `.env.next`. Keep both next to
   the existing files. Merge local overrides into the new files, preserving
   project name, origin, secrets, volumes and bind addresses. Pin `JANOSIK_TAG`
   in `.env.next`. Remove obsolete `SITE_DIR`, `VITE_SITE_URL` and
   `PUBLIC_APP_URL`. Leave `DOCS_BASE_URL=` blank until the site is available.
   An older Compose probe can follow the redirect, so use the matching file
   to check the UI directly. Check for exported shell overrides.
3. Validate the candidate without replacing the installed files.

   ```bash
   docker compose --env-file .env.next -f compose.next.yml config --quiet
   docker compose --env-file .env.next -f compose.next.yml pull
   # Only for installations with the gateway
   docker compose --env-file .env.next -f compose.next.yml --profile mcp pull mcp
   ```

   Pause writers and finish the final backup **with the old Compose file and
   .env still in place**. Verify that both belong to the previous release
   before replacing them with the validated pair. Keep the old image available.
4. Start the collector and app. Single-instance migrations run at startup.
   For replicas follow [the one-shot migration and proxy rollout](SELF-HOSTING.md#rolling-update-and-rollback)
   instead. Preserve the matching `deploy/scale` and `deploy/errors` files.

   ```bash
   docker compose up -d --wait --no-deps log-journal
   docker compose up -d --wait app
   docker compose ps
   # Only for installations with the gateway
   docker compose --profile mcp up -d --wait mcp
   docker compose --profile mcp exec -T mcp node -e "fetch('http://127.0.0.1:8080/ready').then(r=>process.exit(r.ok?0:1))"
   ```

5. Verify the [routing contract](#routing-checks) and inspect migrations,
   previously uploaded files, the journal and an existing account. Check
   the optional [documentation setting](SELF-HOSTING.md#documentation-links)
   and the [agent checklist](agent-launch.md) before resuming traffic.
   A collector outage leaves the API independent. Investigate it separately
   before accepting the upgrade.

## Upgrade rollback

Stop ingress, MCP and every writer. Record the failure and preserve a separate
copy of post-upgrade data before changing anything. Agree how to handle
writes since the backup. Restore the exact previous image, Compose files,
secrets and configuration. Database migrations are forward-only. If schema
or data compatibility is uncertain, restore the complete pre-upgrade set into
a separate clean stack using the [drill](#restore-drill). Verify the earlier
release on that stack before routing traffic back. Keep the failed stack
isolated. When the old image predates the collector, keep its volume offline.
Never use `docker compose down -v` during recovery.

## Routing checks

With `ORIGIN` set to the installation origin including its port, check
headers without following redirects. Verify the UI, API and assets separately.

```bash
curl -sSI "$ORIGIN/"
curl -sS -D - -o /dev/null "$ORIGIN/?mode=register&lng=ru&unknown=drop"
curl -fsS "$ORIGIN/api/v1/health/ready"
curl -fsS "$ORIGIN/app/" | grep '/app/assets/' >/dev/null
curl -fsS "$ORIGIN/app/version.json"
curl -fsS "$ORIGIN/_janosik/gateway.css" -o /dev/null
```

| Request | Earlier bundled site | Current product | Current cache / Location |
| --- | --- | --- | --- |
| GET and HEAD `/` | 200 | 302 | `no-store`, `/app/` |
| GET and HEAD `/?mode=register&lng=ru&unknown=drop` | 200 | 302 | `no-store`, `/app/?lng=ru&mode=register` |
| `/app` | 301 | 301 | `/app/` |
| `/app/`, admin, board and invitation links | 200 | 200 | `no-cache` |
| `/app/s/…?embed=1` | 200 | 200 | `no-cache`, framable, noindex |
| `/app/assets/…`, existing hashed asset | 200 | 200 | immutable for one year |
| `/app/sw.js`, `/app/manifest.webmanifest`, `/app/version.json` | 200 | 200 | `no-cache` |
| `/docs/` and `/ru/docs/` | 200 | 404 | Local response, no redirect |
| Unknown root path, missing API or asset | 404 | 404 | No UI fallback |
| `/api/v1/health/ready` when dependencies are ready | 200 | 200 | Independent of the UI |
| UI shell missing | 503 | 503 | `no-store`, recovery in English or Russian |

A standalone UI built and served with `UI_BASE=/` responds to `/` with
200. An API-only process with empty `STATIC_DIR` returns 404 at `/`.
For an offline check in a test instance, stop the upstream or temporarily
remove the static shell. Request `/app/?lng=en` and `/app/s/test?lng=ru`
with `Accept: text/html`. Both should return 503 with local styles and
keep the share page framable. Restore the upstream and verify the first
SSE frame and normal navigation. `npm run deploy:test` exercises static
nginx and both scale proxies with local Docker images.

## Release handoff

The product maintainer checks the root release version and lockfile, the UI
version in `ui/dist/version.json`, the API version in `backend/package.json`
and the image labels. The MCP package has a separate release cycle.
Follow [the release checklist](../AGENT.md) and [image publication checks](SELF-HOSTING.md#publishing-a-self-host-release-maintainers).
Use a clean checkout of the exact approved product revision with Node 24.
Export to a new, empty destination name. The exporter creates the directory.

```bash
npm ci
node scripts/check-release-version.mjs
npm run openapi:check
npm run docs:export -- /tmp/janosik-snapshot
```

The snapshot carries the product version, source commit and hashes of the
OpenAPI contract, admin audit actions and selected brand assets. Transfer
only this snapshot to the website maintainer. In the separate `janosik-site`
repository, run

```bash
npm ci
npm run import:snapshot -- /tmp/janosik-snapshot
npm run verify:snapshot
npm run check
npm test
npm run build
npm run check:dist
```

Compare `product.json` with the approved version and commit. Check both
`src/content/docs/docs/changelog.md` and `src/content/docs/ru/docs/changelog.md`
against the product changelog. Keep older entries intact. Check EN/RU guide
links and entry actions against the intended deployment. The website package
version tracks its own releases. Its documentation badge identifies the
product version covered by the imported snapshot. Stop website publication
if a digest, release, translation or route check fails. The owner chooses
the publication date. Until then, keep documentation links disabled on the
instance. Restoring the previous site build or clearing `DOCS_BASE_URL`
does not require a product image rollback.
