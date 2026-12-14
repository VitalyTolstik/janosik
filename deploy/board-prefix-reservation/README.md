# Reserve card-key prefixes for existing boards

Use this procedure when enabling automatic card keys on a database with
existing boards that lack reserved prefixes. It extends the instructions in
migration `20261130120000_card_issue_keys` and uses the existing
`BoardCardKeyNamespace` table. A prefix stays reserved after its board is
permanently deleted.

## Maintenance window

All entry points must return HTTP 503 with
`board_prefix_reservation_in_progress` and `Retry-After: 60` while traffic
is paused. This avoids queuing imports or replaying requests after timeouts.

1. Prepare the new image, a backup, and a persistent snapshot directory.
   Put all public and internal entry points in maintenance mode, including any
   standalone HTTP MCP gateway. For Nginx, include
   [maintenance.nginx.conf](maintenance.nginx.conf) in each relevant `server`
   block. Check every reachable entry point. Pass the full HTTP MCP URL as the
   second argument if deployed. MCP over stdio receives the REST API refusal.

   ```sh
   sh deploy/board-prefix-reservation/check-maintenance.sh https://app.example.org https://mcp.example.org/mcp
   ```

2. Disable automatic restart of old replicas, drain in-flight requests, and
   stop every API replica, worker, and other writer to the target database.
   For Compose, stop `app` in all projects that use the database. Block any
   direct routes that bypass maintenance and verify that no application
   connections remain, including clients of separate connection poolers.
   Keep the write barrier in place if reservation exits. Old binaries can
   still create or remove board namespaces while they are running.

   Inspect the target PostgreSQL connections. Known maintenance sessions
   with writes disabled for the window may remain.

   ```sql
   SELECT pid, usename, application_name, client_addr, state
   FROM pg_stat_activity
   WHERE datname = current_database()
     AND backend_type = 'client backend'
     AND pid <> pg_backend_pid();
   ```

3. Apply the migration and verify the unique card-key index. For single-node
   Compose, run the `app` image once with `MIGRATE_ONLY=true`. Use the one-shot
   `migrate` service for scaled Compose. From source, run these commands from
   the root with an explicit `DATABASE_URL` for the target database.

   ```sh
   npm run build:backend
   npm run prisma:deploy -w backend
   npm run db:indexes -w backend
   ```

4. Snapshot all board IDs in `createdAt ASC, id ASC` order, including archived
   and soft-deleted boards. Reserve prefixes in order, committing one board
   at a time. Reruns with the same snapshot preserve existing prefixes,
   counters, and markers. If interrupted before verification, keep maintenance
   active and repeat `reserve` and `verify` with the original snapshot. If the
   board set or order changes, the command fails. Find the writer that bypassed
   the maintenance window before reopening traffic.

   ```sh
   snapshot=/absolute/path/to/cutover/board-ids.json
   npm run reserve:board-prefixes -w backend -- snapshot "$snapshot"
   npm run reserve:board-prefixes -w backend -- reserve "$snapshot"
   npm run reserve:board-prefixes -w backend -- verify "$snapshot"
   ```

   For Compose, run the same three operations from the app image with the
   `app` service stopped. Mount a persistent directory writable by `node` and
   use the same snapshot file throughout.

   ```sh
   (
     set -e
     for phase in snapshot reserve verify; do
       docker compose run --rm --no-deps --user node --entrypoint node \
         -v /absolute/path/to/cutover:/cutover \
         app dist/scripts/reserve-board-prefixes.js "$phase" /cutover/board-ids.json
     done
   )
   ```

5. After `verify` succeeds, start the new API replicas and wait for readiness.
   The API checks prefix reservations before accepting requests. Restore all
   routes, including MCP. Imports reserve a new prefix in the creation
   transaction, even if an export contains a date older than the snapshot.
   Existing prefixes and previously reserved suffixes stay in place.

6. Run card numbering separately. The backfill uses reserved prefixes, preserves
   existing keys, and assigns the remaining keys in `createdAt, id` order.
   Creating a card on an old board can return `409 card_keys_backfilling`
   while unnumbered cards and an incomplete marker remain. Creating or importing
   a new board is already available. Reruns process the remaining cards.

   ```sh
   npm run backfill:card-keys -w backend
   npm run backfill:card-keys -w backend -- --dry-run
   ```

   For Compose, run `dist/scripts/backfill-card-issue-keys.js` from the same
   `app` image via `--entrypoint node`. The final dry run must report zero
   remaining cards.

Preserve previously issued prefixes even if their order differs from the
snapshot order. During a binary rollback, retain the namespace table and the
key column. Before retrying after running an old binary, close every entry
point, stop writers, and take a fresh snapshot of the current board set.

## Verification

Run the [PostgreSQL scenarios](../../backend/test/card-issue-keys.e2e-spec.ts)
with an isolated `TEST_DATABASE_URL`.

```sh
npm run test:e2e -w backend -- card-issue-keys.e2e-spec.ts
```

With `JC` available, two existing boards with the same title receive `JC` and
`JC2` in `createdAt, id` order. An import with an older timestamp still gets
`JC3`. After an interrupted reservation, rerunning preserves the first
reservation and completes the second without numbering cards. During
maintenance, creation and import through REST, the master console, and MCP
all return HTTP 503.
