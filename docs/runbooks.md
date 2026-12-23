# Janosik operations and recovery

Keep this file, [SELF-HOSTING.md](SELF-HOSTING.md), [the journal guide](local-log-journal.md)
and [the agent checklist](agent-launch.md) ([Русский](agent-launch.ru.md)) with every
installation. Download the matching product source archive and images while
online. Recovery uses local files, Docker Compose, Bash and the bundled
PostgreSQL 16. The installer only initializes a new directory.
The commands use Linux tools including `tar` and `sha256sum`. If the
installation uses extra Compose files, include their `-f` options in order
on every command. Use the corresponding target files for validation.

Check `docker compose config --services`. These procedures assume
`app`, `postgres`, `redis` and `log-journal`. If this installation has never
used a collector, see [upgrading without a journal](#upgrading-an-installation-without-a-journal).
For other layouts consult the installed release for backup and restore, and
the target release for migration prerequisites.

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
   stopping writers, get the helper image with `docker pull alpine:3.20`
   if needed. If using the optional MCP gateway, stop it with
   `docker compose --profile mcp stop mcp`. Stop the collector last.
   PostgreSQL holds checkpoints and pending deliveries.
   SQLite holds the event detail and `retention.json` holds retention settings.
   Save all three data sets from the same paused interval.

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
docker run --rm --volumes-from "$collector_id:ro" alpine:3.20 \
  sh -ec 'cd /data/journal && sha256sum ./*.sqlite' > "$BACKUP/journal.sha256"
test -s "$BACKUP/postgres.sql"
tar tzf "$BACKUP/uploads.tar.gz" >/dev/null
tar tzf "$BACKUP/journal.tar.gz" >/dev/null
(cd "$BACKUP" && sha256sum .env docker-compose.yml postgres.sql journal.sha256 *.tar.gz > SHA256SUMS)
```

Preserve custom proxy files and overrides separately. Archive
the exact image references from the running stack with `docker image save`,
including the PostgreSQL, Redis and helper images. Verify the digest or image
ID matches the running container before accepting a mutable tag. Protect
the four journal credentials separately or let a new isolated stack issue
a fresh coordinated set. [Credential rotation](local-log-journal.md#collector-access-and-credential-rotation)
covers custom mounts.

If any command fails, keep writers stopped and repeat the entire backup
into a new directory. Retain an encrypted off-host copy. A board or account
export omits uploaded files. A backup is only verified after a restore drill.

- **Routine backup.** Run `docker compose start log-journal`. Wait for a
  healthy collector, then run `docker compose start app`. Check
  `/api/v1/health/ready` before restarting MCP and reopening ingress.
- **Final backup before an upgrade.** Keep writers, the collector and MCP
  stopped and traffic paused. Continue with the [upgrade](#upgrade) only
  after checking the complete set.

## Restore drill

Use a separate host or VM with outbound mail, webhooks and external services
blocked. Retain the source backup unchanged. Load archived images with
`docker image load`, including `alpine:3.20`. Verify image IDs
against the recorded set. Set `BACKUP` to the absolute path of that set and
run `(cd "$BACKUP" && sha256sum -c SHA256SUMS)` before using it. Copy
`.env` and the matching `docker-compose.yml` to a new directory. Work there
with a **new** `COMPOSE_PROJECT_NAME` in the copy of `.env`.
Use `APP_BIND_ADDRESS=127.0.0.1`, a free `PORT` and an isolated
`PUBLIC_ORIGIN`. For a local HTTP drill only, use
`PUBLIC_ORIGIN=http://localhost:3210`, `PORT=3210` and `COOKIE_SECURE=false`.
Check overrides, external volumes and inherited shell variables before running Compose. Confirm `docker compose config --quiet`
passes and inspect the target volume names privately. Stop on any connection
to the production network, data or queues.

The following commands target an **empty** PostgreSQL database and two new
volumes. Use a fresh Redis and separate journal credential volumes.
`docker compose create` allocates containers without starting writers.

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
# Verify the restored databases before the first write.
docker run --rm -i --volumes-from "$(docker compose ps -aq log-journal):ro" alpine:3.20 \
  sh -ec 'cd /data/journal && sha256sum -c -' < "$BACKUP/journal.sha256"
docker compose up -d --wait --no-deps log-journal
docker compose up -d --wait app
```

After startup verify a known card key, epic, link, comment and
activity entry, compare downloaded bytes with the original, check that a
read-only account still cannot write and add a new comment with a permitted
test account. Compare the old event range separately from new startup events.

If a required file or digest is missing or mismatched, stop before import.
Recover a complete set from the same paused interval, recheck every digest
and only then start a new drill. If a restore fails, leave that copy isolated. Correct the cause and retry
on new empty volumes. Never overlay SQLite segments from different backups.
Check readiness and the UI, sign in, open a board, download a known attachment,
inspect the journal and compare dates and record counts. Check agents on a
disposable board. Record the release, backup ID, recovery time and result.
Do not enable outgoing integrations during a drill.

## Upgrading an installation without a journal

Check `docker compose config --services` against the **running** deployment.
If it never included `log-journal`, use the backup and restore steps above
with these changes. Stop every writer and keep the original Compose file,
environment, images, database dump and uploads. Skip the collector ID, its
stop and start commands, and both journal archives and checksums. Validate
the app ID alone. Use this file list in the protected backup directory.

```bash
(cd "$BACKUP" && sha256sum .env docker-compose.yml postgres.sql uploads.tar.gz > SHA256SUMS)
```

Restore with the saved Compose file into an isolated project. Create only
`app` after PostgreSQL and Redis are ready. Restore the SQL and uploads into
empty volumes before starting `app`. Check the original account, board,
comment, token and downloaded bytes. A new collector starts with the
candidate. Keep its volumes separate on rollback. If the running deployment
already has a journal, a missing journal backup must stop the upgrade.
After a successful restore drill, follow the [target upgrade](#upgrade).
Use the same backup adjustments for the final copy while writers are stopped.

## Upgrade

1. Read the [upgrade prerequisites](SELF-HOSTING.md#upgrade) and schedule a
   maintenance window. Rehearse on an isolated restore. Preserve the running
   image, overrides and backup set. Save the exact running images before
   pulling candidates, as a mutable tag may start pointing to a new image.
   Stop on failed checks, unverified backup or insufficient storage.
2. Download the Compose file from the target tag as `compose.next.yml` and
   copy the current `.env` to a protected `.env.next`. Keep both next to
   the existing files. Merge local overrides into the new files, preserving
   project name, origin, secrets, volumes and bind addresses. Pin `JANOSIK_TAG`
   in `.env.next`. Leave `DOCS_BASE_URL=` blank for installations without a
   documentation site. Check for exported shell overrides and confirm the
   health probe checks the UI directly.
3. Validate the candidate without replacing the installed files.

   ```bash
   docker compose --env-file .env.next -f compose.next.yml config --quiet
   docker compose --env-file .env.next -f compose.next.yml pull
   # Only for installations with the gateway
   docker compose --env-file .env.next -f compose.next.yml --profile mcp pull mcp
   ```

   Pause writers and finish the final backup **with the running stack’s Compose
   file and .env in place**. Verify that both match the running image before
   replacing them with the validated pair. Keep that image for rollback.
   Install `compose.next.yml` as `docker-compose.yml` and `.env.next` as `.env`.
   Recheck `docker compose config --quiet` and the migration prerequisites.
4. For an installation that predates board prefixes, complete the
   [board key migration](#board-key-migration) before starting the API.
   Start the collector and app. Single-instance migrations run at startup.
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
   uploaded files, the journal and an existing account. Check
   the optional [documentation setting](SELF-HOSTING.md#documentation-links)
   and the [agent checklist](agent-launch.md) before resuming traffic.
   A collector outage leaves the API independent. Investigate it separately
   before accepting the upgrade.

## Board key migration

An API with unreserved board prefixes refuses to start. For an installation
with existing boards and no prefixes, stop all writers,
including MCP and imports. Keep traffic paused until verification passes.
Use the target Compose file with the same project and database. Check the
[maintenance prerequisites](SELF-HOSTING.md#upgrade) first. Use the
[prefix reservation procedure](../deploy/board-prefix-reservation/README.md)
to close every public and internal entry point and verify the maintenance response. On a scaled
deployment, run the one-shot migration job instead of `MIGRATE_ONLY` and
keep all API replicas stopped during reservation. Include both Compose files
on every command. With a one-shot job, skip the `MIGRATE_ONLY` command below.

Set `CUTOVER` to a new absolute directory outside the web root, private
and writable by the container's `node` user (UID 1000). Keep the snapshot
on the host until the migration is verified.

```bash
set -euo pipefail
: "${CUTOVER:?Set the absolute path for the board snapshot}"
docker compose up -d --wait postgres redis
docker compose run --rm --no-deps -T -e MIGRATE_ONLY=true app
for phase in snapshot reserve verify; do
  docker compose run --rm --no-deps -T --user node --entrypoint node \
    -v "$CUTOVER:/cutover" app dist/scripts/reserve-board-prefixes.js \
    "$phase" /cutover/board-ids.json
done
docker compose run --rm --no-deps -T --user node --entrypoint node \
  app dist/scripts/backfill-card-issue-keys.js
docker compose run --rm --no-deps -T --user node --entrypoint node \
  app dist/scripts/backfill-card-issue-keys.js --dry-run
```

After an interruption, reuse the same snapshot and repeat only `reserve`
and `verify` before resuming the backfill. Stop if the snapshot no longer
matches the boards. Confirm zero cards remain in the dry run, then resume
[the upgrade](#upgrade) at the collector startup.

## Upgrade rollback

Stop ingress, MCP and every writer. Record the failure and preserve a separate
copy of post-upgrade data before changing anything. Agree how to handle
writes since the backup. Restore the exact pre-upgrade image, Compose files,
secrets and configuration. Database migrations are forward-only. If schema
or data compatibility is uncertain, restore the complete pre-upgrade set into
a separate clean stack using the [drill](#restore-drill). Verify the restored stack
before routing traffic back. Keep the failed stack isolated.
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

| Request | Status | Cache or location |
| --- | --- | --- |
| GET and HEAD `/` | 302 | `no-store`, `/app/` |
| GET and HEAD `/?mode=register&lng=ru&unknown=drop` | 302 | `no-store`, `/app/?lng=ru&mode=register` |
| `/app` | 301 | `/app/` |
| `/app/`, admin, board and invitation links | 200 | `no-cache` |
| `/app/s/…?embed=1` | 200 | `no-cache`, framable, noindex |
| `/app/assets/…`, existing hashed asset | 200 | immutable for one year |
| `/app/sw.js`, `/app/manifest.webmanifest`, `/app/version.json` | 200 | `no-cache` |
| `/docs/` and `/ru/docs/` | 404 | Local response, no redirect |
| Unknown root path, missing API or asset | 404 | No UI fallback |
| `/api/v1/health/ready` when dependencies are ready | 200 | Independent of the UI |
| UI shell missing | 503 | `no-store`, recovery in English or Russian |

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
and the image labels. Match the website, documentation and skill to the product release. Verify the
separately versioned MCP package and registry metadata.
Follow [the release checklist](engineering.md#release-preparation) and [image publication checks](SELF-HOSTING.md#publishing-a-self-host-release-maintainers).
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

Compare `product.json` with the approved product version and commit. Check
English and Russian guide links and entry actions against the intended
deployment. The documentation badge displays the edition in `docs-version.json`.
Check the website package and lockfiles too. Stop website publication
if a digest, release, translation or route check fails. Enable documentation
links only after checking the published site. You can roll back a website
build or clear `DOCS_BASE_URL` independently of the product image.

## Release decision and first 72 hours

Keep the candidate private until the owner approves publication. Record the
commit, tag, image digests, independent review and CI results. Require a
clean install on both supported Linux architectures (amd64 and arm64),
a verified backup and rollback, MCP compatibility, and the agreed load
and browser checks. Review SBOMs and provenance for both images. Stop for
unresolved high or critical findings without a documented disposition.
A local test cannot certify another host's capacity or proxy configuration.

- **Before opening traffic**, name the operator and backup, capture baseline
  latency and error rates, and test UI, readiness, login, board writes,
  attachments, event delivery and agent approval on a disposable board.
- **First hour**, check readiness, 5xx responses, latency, reconnects,
  collector delivery, free disk and queue backlog every 15 minutes.
- **Hours 1–24**, repeat hourly and verify a scheduled backup. At 24, 48
  and 72 hours repeat the smoke tests and record usage and open incidents.
- **At any time**, pause the rollout for lost writes, unexpected access,
  failed migrations or sustained unavailability. Close ingress, stop writers,
  keep evidence and follow [rollback](#upgrade-rollback). Record the owner's
  decision before resuming. Close the observation window only after reviewing
  the 72-hour results.
