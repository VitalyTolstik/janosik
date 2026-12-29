# Janosik engineering rules

Start with [AGENTS.md](../AGENTS.md) for the board workflow, checks, Git
permissions, and handoff. Use the sections below that apply to the change.

## UI

- Use React, TypeScript, Tailwind, existing shadcn/Radix components, Lucide,
  and [theme tokens](../ui/src/index.css). Use the project's lucide-animated
  components for animated icons. Keep the palette in the tokens.
- Use PascalCase for React components and their tests. Use kebab-case for
  new utilities, hooks, and configuration. Keep existing names consistent.
  Model states with types, avoid `any`, and explain non-obvious decisions.
- Update both [UI locales](../ui/src/locales). Check long strings, empty
  data, loading, and errors. For visual changes, open light and dark themes
  on a narrow phone and a wide screen. Check keyboard navigation, focus,
  touch targets, and the actual width of side panels.
- Reset dialog drafts by remounting. Put state inside `DialogContent` or
  `PopoverContent` and use the entity ID as the `key` when it changes. Explain
  cases that need persistent state or where remounting is too expensive.
  Preserve the closing animation.
- Virtualize columns, tables, and unbounded calendar lists. The fixed month
  grid can render in full. Pass all IDs to `SortableContext`. Keep `items`,
  `sensors`, and `measuring` stable. Test dragging beyond the visible window.
- When changing row height, check `CARD_ROW_HEIGHT`, `COMPACT_CARD_ROW_HEIGHT`,
  `TABLE_ROW_ESTIMATE`, virtual window offsets, and `*.virtualization.test.tsx`.
  Explain a blocked action through an accessible tooltip or message.

## Commands and undo

The client and server share the [board reducer](../shared/src/store/board-reducer.ts).

1. Commands are serializable and specify the desired state. Include `at`,
   new entity IDs, `activityIds`, and move positions in the payload. Keep
   storage access, clock reads, and random generation out of the reducer.
   `withActivity` controls the activity record only.
2. Update [the inverse command](../shared/src/store/invert.ts) with the command
   type. Verify apply, replay, and full restoration, including timestamps and
   activity. Skip empty history entries on undo.
3. Allow the internal inverse to restore state across collection and WIP limits.
   Keep authorization on the server and disregard an `inverse` flag from an
   external request.
4. For a new operation, verify API handling, entity versions, idempotency,
   events, audit, authorization, and associated MCP tools. Preserve the privacy
   of public board projections.

### Card keys during recovery

Restore the issued `issueKey` from the saved PostgreSQL row. Ignore keys in
client snapshots, including undo, redo and run rollback. A retained legacy
row without a key uses the normal allocator. Retry `card_keys_backfilling`
when the ordered backfill owns the sequence.

Archiving does not start the purge clock. Never issue a replacement key
or reuse a retired key. Recovery depends on the entry point.

- A direct restore command fails atomically with `404 restore_target_missing`
  when a required row has been purged. Whole-board restore only revives
  surviving rows deleted with that board.
- Recently deleted checks the retention deadline. It can return
  `410 retention_expired` before the next cleanup sweep removes the row.
- A run rollback preview marks a missing target as `missing`. Applying it
  returns `409 run_conflict`. Expired run history yields `409 run_expired`.

## API, data, and diagnostics

- Follow the [environment schema](../backend/src/config/env.ts) and
  [OpenAPI contract](../contracts/openapi.yaml). Cross-check settings against
  the environment examples and Compose. Ship model changes with a migration
  and a recovery plan. Verify `TEST_DATABASE_URL` before running write tests.
- Distinguish board roles, the key owner's permissions, token scopes, and
  master console privileges. Check authorized access, denial, loss of access,
  and isolation of other boards' data in responses and logs.
- Keep server-mode board data on the server and out of localStorage. On account
  switch, clear the link to old state, subscriptions, and caches. Test session
  expiration, reconnect, and missed events.
- For SSE in Playwright, wait for a specific response or UI state. An open
  stream makes `networkidle` unreliable. Create data and test accounts in an
  [isolated stack](../e2e/README.md).
- Follow the [journal rules](local-log-journal.md). Keep technical details and
  stack traces out of the user interface. Keep tokens, cookies, attachment
  contents, and full request bodies out of logs.
- Check MCP tools against the running server and the [MCP guide](../mcp/README.md).
  When changing a tool, verify transports, permissions, errors, recipes, and the
  [skill](../skills/janosik/SKILL.md). Refer readers to the current tool catalog
  for counts.

## Release preparation

Local verification can run independently. Publishing a tag, image, npm
package, website, or GitHub Release requires the owner's release decision.

1. Identify the exact version and revision. Reconcile changes with
   [CHANGELOG.md](../CHANGELOG.md), installation guides,
   [.env.example](../.env.example), and issue templates. Preserve the history.
   Update the verified version after the checks.
2. For a [Lite-only patch](release-dependencies.md), verify the native manifests and desktop tag independently.
   For a coordinated release, use the same release number for all workspaces, the npm lockfile, the MCP
   registry manifest, Lite's Tauri and Cargo manifests, and its Cargo lockfile.
   Run the [version checks](../scripts/check-release-version.mjs).

   ```bash
   node scripts/check-release-version.mjs
   RELEASE_TAG="v$(node -p 'require("./package.json").version')" node scripts/check-release-version.mjs
   npm run openapi:check
   UI_BASE=/app/ npm run build -w ui
   cat ui/dist/version.json
   npm run build:backend
   ```

3. Check the UI, API, master console, OCI labels, and both architectures of
   the app and MCP gateway. Verify a clean install, upgrade, and backup
   restoration using the [runbooks](runbooks.md). Record the results and any
   outstanding deviations against the release candidate.
4. After the authorized merge, verify the release PR SHA and confirm it is
   on `origin/main`. Use that commit. Wait for the `v*` tag workflow to build
   and [check the images and manifests](SELF-HOSTING.md#publishing-a-self-host-release-maintainers).
   Keep the existing `latest` tag on prereleases.
5. For an authorized GitHub Release, check the existing tag, release notes
   from the changelog, and upgrade instructions. For an RC, use `--prerelease --latest=false`.
   Verify published versions, digests, and installation from public artifacts.
   If publication fails, record the state and agree on recovery before continuing.
   Preserve published tags.
6. Transfer a snapshot of the verified commit using the [release handoff](runbooks.md#release-handoff).
   Match the website, documentation and Cloud release to the same version.
   For a coordinated release, use the same commit for the App, Lite and MCP tags. Check the published
   downloads before switching the public links.
