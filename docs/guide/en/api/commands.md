# Command API

Board content (columns, cards, labels, checklists, links, covers, moves)
does not travel as ordinary REST. The client posts a `CommandRequest` to the
board's command endpoint, and the server replays the very same `BoardAction`
through the shared `boardReducer`. Membership, comments, board
creation/import/deletion and files are exceptions, and they live in [REST
endpoints](rest.md).

Every command is attributed: a browser session records
`actorType: "human"`, a personal API token (`jnk_…`) records `"agent"`,
and the master panel records `"admin"`. The
type rides on the command delta, the SSE frames and the activity feed
(`GET /boards/:id/activity`) so the history can tell an agent's edits from a
teammate's, and the card history marks agent entries with an "Agent" badge.

## Which identifier to use

| Identifier | Use |
| --- | --- |
| `issueKey` | Human-readable card key. [Resolve it](rest.md) within its board first. |
| `cardId` | Address an existing card in an action. |
| `commandId` | Identify one intended command. Preserve the ID and input for a safe retry. |
| `X-Request-Id` | Locate one HTTP attempt in the [diagnostic journal](../admin/monitoring.md). |
| `X-Run-Id` | When returned, open the corresponding agent run for review. |

## Apply a command

```
POST /api/v1/boards/:id/commands
```

Use a browser session (JWT) or a PAT with a board role of `ADMIN` or `MEMBER`.
A `VIEWER` receives `403`. An unknown or soft-deleted board returns `404`.
With `AGENT_REQUIRE_SESSION=true`, send `X-Agent-Session: <sessionId>` for
both single commands and batches using a PAT. See [agent sessions and
attribution](rest.md#agent-sessions-and-attribution).

Request body (`CreateCommandDto`):

| Field             | Type    | Required | Constraints                                                                |
| ----------------- | ------- | -------- | -------------------------------------------------------------------------- |
| `commandId`       | string  | required | non-empty, at most 64 characters; the idempotency key                      |
| `action`          | object  | required | a `BoardAction`, validated strictly by the shared validator                |
| `ifMatch`         | integer | optional | expected board `seq`; must be `>= 0`                                       |
| `ifMatchVersions` | object  | optional | per-entity preconditions; keys and integer values validated in the service |
| `clientRunId` | string | optional | Run key for a single destructive PAT command, 8–64 characters matching `[A-Za-z0-9_-]`. |

Response `200` (`CommandResponse`):

```json
{ "seq": 42, "versions": { "card:abc": 7, "column:xyz": 3 } }
```

A command that creates or restores cards also returns
`issueKeys: { "<cardId>": "JC-001" }` — the server-assigned human keys the
optimistic client cannot predict. The same map rides on the SSE frame and the
`?since=` delta so a reconnecting tab sees it.

`seq` is the board's monotonic sequence number. `versions` holds the version
counter of every entity the command actually wrote.

The server stamps `boardId` on the action it stores and broadcasts, so callers
may omit it; a client value that disagrees with the route is replaced, and
`boardId` does not take part in the idempotency comparison.

### Validation and the command clock

The shared validator rebuilds the action from a per-type allow-list instead
of passing the input through. A field the action type does not define is
dropped before the reducer, the command log or the SSE stream see it. Ids are
at most 128 characters, and `__proto__` is refused as an id. The inverse-only
fields (`boardUpdatedAt`, `cardUpdatedAt`, `cardActivity`) are kept only on a
command marked `inverse: true`, and `cardUpdatedAt` and `cardActivity` only on
the action types whose inverse carries them. Elsewhere they are dropped; when
kept, they are validated like any other field.

Every timestamp in the payload (`at`, `dueDate`, the `createdAt`-style fields
of a `RESTORE_*` snapshot) must lie within the JavaScript Date range
(±8.64e15 ms). A value outside it answers `400` with the offending path in
`field`, for example `"field": "action.at"`.

`at` is the command clock: the reducer stamps it into `createdAt`,
`updatedAt`, `archivedAt` and the rest. The server trusts it within five
minutes of its own clock. An `at` further off is replaced with the server time
before the command is applied, so timestamps more than five minutes away from server time are not retained.

### Idempotency

`commandId` is a globally unique idempotency key, claimed in the
unpartitioned `CommandKey` registry for the `Command` row. A retry that reuses
the same `commandId` with the same action returns the stored `result` without
applying the action a second time and without consuming a second `seq`. The
comparison ignores `at`, so a retry sent later with a fresh clock still
matches. A `commandId` already used by another board answers `409
id_conflict`.

Reusing a `commandId` with a different action answers `409`:

```json
{
  "message": "commandId already used with a different payload",
  "field": "commandId"
}
```

Answering with the first command's result would tell the client that its new
action had been applied. A `commandId` already used on a different board also
answers `409` with `"field": "commandId"`.

### Optimistic concurrency

Two optional preconditions guard against clobbering:

- `ifMatch` is the board `seq` the client last saw. When it differs from the
  current `seq`, the server answers `409 { "conflict": "version", "currentVersion": n }`.
- `ifMatchVersions` is a map keyed by a touch label (`board:<id>`,
  `column:<id>`, `card:<id>`, `label:<id>`, `checklist:<id>`,
  `checklistItem:<id>`, `epic:<id>`) with the entity `version` the client last saw. Every
  listed key must still hold that version. A stale or missing entity answers
  `409 { "conflict": "version", "currentVersion": n }`. An unknown key, or a
  non-integer value, answers `400 { "field": "ifMatchVersions" }`, and so does
  a `board:` key naming any board but the target. Omitted keys are not
  checked, so positional changes stay last-write-wins.

`ifMatchVersions` keys are resolved on the target board only. An entity id
that lives on another board reads as missing and answers `409`, so the
precondition cannot be used to probe the versions of boards the caller is not
a member of.

`ifMatchVersions` is what makes undo of a text edit safe: if another writer
changed the entity since, the server rejects the undo request, preventing the
client from overwriting another user’s changes.

### Conflicts

A refused command answers `409` with a `ConflictError` body
`{ "conflict": "<category>", "currentVersion": n }`. A `version` conflict
also carries `versions`, the actual `card:`/`column:`/`board:` versions of
the entities pinned by `ifMatchVersions`; merge them into the next attempt
and retry only the touched entity, or switch to the targeted card intents in
[REST · Targeted card intents](rest.md#targeted-card-intents). The categories
are:

| `conflict` | Meaning                                                              |
| ---------- | -------------------------------------------------------------------- |
| `version`  | an `ifMatch` or `ifMatchVersions` precondition is stale (`versions`) |
| `wip`      | the command would break a collection or WIP limit                    |
| `id`       | the command names an entity id that already belongs to another board |
| `workflow` | a `MOVE_CARD` is forbidden by the board's configured workflow        |

### Board workflow

`SET_BOARD_WORKFLOW` replaces (or clears) the whole optional workflow in one
command. Only an `ADMIN` can apply it. A `MEMBER` receives `403`. Omit
`workflow` or send `null` to clear it. To retain the configuration and
suspend enforcement, set `enabled: false`. Every workflow object requires
`doneColumnIds` and `transitions` arrays, even when disabled. Omit
`initialColumnId` to use the first column.

```json
{
  "commandId": "cmd-…",
  "action": {
    "type": "SET_BOARD_WORKFLOW",
    "boardId": "board-…",
    "at": 1730000000000,
    "workflow": {
      "schemaVersion": 1,
      "enabled": true,
      "initialColumnId": "col-backlog",
      "doneColumnIds": ["col-done"],
      "transitions": [
        {
          "id": "backlog-doing",
          "fromColumnId": "col-backlog",
          "toColumnId": "col-doing",
          "allowedRoles": ["ADMIN", "MEMBER"],
          "conditions": ["requireAssignee"]
        }
      ]
    }
  }
}
```

The shared validator checks the shape (schema version 1, unique `from → to`
pairs, no self-edge, roles ⊆ `{ADMIN, MEMBER}`, known conditions, at most 200
transitions). The server additionally checks inside the board lock that every
referenced column exists, that an enabled workflow has at least two columns,
and that an enabled workflow has at least one **active** transition. A bad
reference is `400 { "field": "action.workflow.transitions[0].toColumnId" }`.

`UNARCHIVE_CARD` and `RESTORE_CARD` are column changes too: the server checks
the transition from the card's original column to the requested target with the
same role and condition rules, and answers the same `409 workflow` when the
target is forbidden. Restoring to the original column is always allowed.

A blocked move answers:

```json
{
  "conflict": "workflow",
  "currentVersion": 42,
  "workflow": {
    "code": "transition_not_allowed",
    "fromColumnId": "col-backlog",
    "toColumnId": "col-done",
    "allowedToColumnIds": ["col-doing"]
  }
}
```

`code` is `transition_not_allowed`, `role_not_allowed` or `condition_failed`;
`condition_failed` also carries `failedConditions`. The move is checked before
WIP, and `inverse: true` gets no exemption: undo of a move obeys the current
workflow. Read `workflow` from `GET /boards/:id` to find the configured
start and completion columns. Export files use `schemaVersion: 4` and include
epics and their card assignments. Import accepts schema versions 1–4.

The `wip` check mirrors the reducer's collection guards: `LIMITS` on columns,
cards per column, labels per board, labels per card, links per card, checklists
per card and items per checklist, plus the column WIP limit. The current hard
cap is **1000 active cards per column**; archived cards do not count toward
it. A client-supplied `inverse: true` flag buys no exemption — including for
`RESTORE_*`: a restore that would be the 51st label, the 21st checklist, a
101st item or a card in a full WIP column is refused like the fresh add it
performs. The server can waive applicable limits during a run rollback. Restoring
an epic deleted on the same board can also exceed the epic creation limit.

The `id` check exists because entity ids are global primary keys while
commands are board-scoped: an id that already lives on another board would be
silently rewritten by the upserts. On the same board an id also keeps its
owner: a checklist/item/link id may be revived only by the card/checklist that
already owns it. Re-parenting it answers `409 { code: "id_conflict",
conflict: "id" }` and writes nothing.

### Other errors

| Status | Cause                                                                          |
| ------ | ------------------------------------------------------------------------------ |
| `400`  | `action` fails the shared validator; body carries `field` and `message`        |
| `400`  | unsupported action type; body carries `field: "action.type"`                   |
| `400`  | a timestamp outside the Date range; `field` names its path                     |
| `400`  | `ifMatchVersions` key or value is invalid                                      |
| `403`  | caller is a `VIEWER`; or a non-`ADMIN` sends `ARCHIVE_BOARD`/`UNARCHIVE_BOARD`/`SET_BOARD_WORKFLOW` |
| `404`  | board not found                                                                |
| `409`  | a conflict (see above), or `commandId` used on another board                   |
| `409`  | `commandId` reused with a different action; `field: "commandId"`               |
| `408`  | `code: "request_timeout"`: the command was aborted before it could be applied; nothing was applied; `X-RateLimit-Queued-Ms` reports the queue wait |
| `413`  | the serialized `action` exceeds `MAX_COMMAND_BYTES` (2 MB)                     |
| `503`  | `code: "rate_limited"`: insufficient board tokens or a full per-board queue; retry after `Retry-After` with the same `commandId` |
| `503`  | `code: "board_write_timeout"`: the board write timed out under load            |

A `503` with `board_write_timeout` means the transaction holding the board's
write lock timed out and was rolled back, so nothing was applied. Retry with
the same `commandId`: the idempotency key makes the retry safe.

A `503` with `rate_limited` is backpressure, not an outage. A command over the
shared board budget waits up to `AGENT_COMMAND_QUEUE_MS` (default `1500` ms,
maximum `30000`) for enough board tokens and queue capacity; if the budget or
the per-board queue (64 queued requests/batches / 32 MiB of serialized parsed JSON,
approximate for object overhead / bounded chain) stays exhausted,
nothing is applied
and the reply carries `Retry-After`, the `rate_limited` envelope with
`scope: "board"`, and `X-RateLimit-Queued-Ms` with the total queue wait (`0`
when the queue cap rejects immediately). Retrying the same `commandId` is
safe. A batch is charged by `commands.length` on the board, token **and
session** budgets. A queued command or batch that succeeds returns `200` with
`X-RateLimit-Queued-Ms` reporting the total queue wait.

Commands that reference unknown entities no-op exactly like the reducer and
are still recorded. A replay returns the stored no-op result.

## Apply a batch of commands

```
POST /api/v1/boards/:id/commands/batch
```

Auth and role are the same as the single endpoint. The body is
`CommandBatchRequest`:

```json
{
  "commands": [
    {
      "commandId": "cg-001",
      "action": {
        "type": "ADD_CARD",
        "at": 1730000000000,
        "newCardId": "card-1",
        "columnId": "col-1",
        "title": "Bulk card"
      }
    },
    {
      "commandId": "cg-002",
      "action": {
        "type": "SET_CARD_PRIORITY",
        "cardId": "card-1",
        "at": 1730000000000,
        "priority": "high"
      }
    }
  ],
  "clientRunId": "bulk-import-001"
}
```

The server applies every command in order, in **one** transaction under the
board's single write lock — one lock, one aggregate load and one cross-board id
check for the whole batch. Each command writes its own `Command` row, so
`seq`, `commandId` idempotency, attribution, undo and the SSE feed are exactly
as for the single endpoint. The response is `CommandBatchResponse`:

```json
{
  "runId": "run-01",
  "results": [
    { "seq": 42, "versions": { "card:abc": 7 } },
    { "seq": 43, "versions": { "card:abc": 8 } }
  ]
}
```

One `CommandResponse` per request command, in order; a retried `commandId`
returns its stored result.

The batch is **all-or-nothing**: if any command fails, the whole batch rolls
back. A create command and its follow-up field updates are either all applied
or none are.
The array holds at most `COMMAND_BATCH_MAX` (100) commands — a longer array
answers `400`. Each command is validated and size-capped exactly like a single
one, so if any command exceeds the size limit, the server returns `413` before acquiring the board lock.

`ifMatch`/`ifMatchVersions` are checked at each command's own point in the
batch. Because the earlier commands advance the board `seq`, pin the board
version on the **first** command only — the later ones see the earlier
command's `seq`.

The batch is what makes an agent's multi-step edit one round-trip:
`create_card` with a description, priority, assignee and due date is a single
`ADD_CARD` + field-commands batch, not five requests.

A **PAT** batch creates exactly one board-scoped `AgentRun` (`kind: "batch"`)
and returns its id as `runId` (also in `X-Run-Id`). Reuse the optional
`clientRunId` (8–64 `[A-Za-z0-9_-]`) to key that run; another plan on the same
key is `409 run_conflict`. A browser batch creates no run. If any action is
destructive, the whole batch needs one approval: send `X-Approval-Id` after a
human approved the exact plan, or the first call answers `409
approval_required` with `approvalId`, `planHash` and `expiresAt` without
applying anything. See [Approvals](rest.md#approvals) and
[Runs and rollback](rest.md#runs-and-rollback). A PAT never sends
`RESTORE_*` commands; those are browser undo and answer `403 scope_denied`.

## Read the command log

```
GET /api/v1/boards/:id/commands?since=<seq>
```

Auth: user auth. Role: any member, `VIEWER` included. Returns
`CommandDeltaEntry[]`, oldest first: the commands with `seq` greater than
`since`. `since` is a non-negative integer or absent (absent means `0`); any
other value answers `400`. The response is capped at 5000 entries.

This is the delta catch-up a client runs after an SSE gap. The server never
answers with a partial history. When the gap cannot be replayed faithfully,
because more than 5000 commands follow `since` or `since` is no longer in this
board's log (the retention sweep trimmed it), the response is an empty array
with the header `X-Delta-Resync: 1`. The client must then re-read the board
with `GET /boards/:id` and resume from its `X-Board-Seq` header.

The live stream is documented in [REST endpoints](rest.md); it sends a
`resync` frame in the same situation.

## DTOs

### CreateCommandDto

The request body above. `commandId` and `action` are required; `ifMatch` and
`ifMatchVersions` are optional.

### CommandRequest

The shared wire shape the DTO mirrors:

| Field             | Type                     | Required | Meaning                                       |
| ----------------- | ------------------------ | -------- | --------------------------------------------- |
| `commandId`       | string                   | required | client idempotency key                        |
| `action`          | `BoardAction`            | required | the reducer action to apply                   |
| `ifMatch`         | number                   | optional | expected board version                        |
| `ifMatchVersions` | `Record<string, number>` | optional | per-entity preconditions keyed by touch label |

### CommandResponse

| Field      | Type                     | Meaning                                                  |
| ---------- | ------------------------ | -------------------------------------------------------- |
| `seq`      | number                   | monotonic board sequence, the ordering and board version |
| `versions` | `Record<string, number>` | version counters of the entities the command touched     |

### CommandDeltaEntry

One entry of the delta feed:

| Field       | Type          | Meaning                                                                     |
| ----------- | ------------- | --------------------------------------------------------------------------- |
| `seq`       | number        | the command's board sequence                                                |
| `action`    | `BoardAction` | the committed action, exactly as applied                                    |
| `actorId`   | string        | who issued the command                                                      |
| `actorType` | `"human" \| "agent" \| "admin"` | Author type. Treat an absent value as `"human"`. |
| `commandId` | string        | the idempotency key the command was sent with                               |
| `touches`   | string[]      | the entities the command wrote, as touch labels; empty when nothing changed |

`commandId` lets a client recognise its own echo by key rather than by
`actorId`: one account may send commands from several tabs or from multiple
agents using the same API key.

### ConflictError

| Field            | Type                         | Meaning                   |
| ---------------- | ---------------------------- | ------------------------- |
| `conflict`       | `"version" \| "wip" \| "id" \| "workflow"` | the conflict category     |
| `currentVersion` | number                       | the board's current `seq` |

## Command envelope

Every board-scoped action carries these fields on top of its own:

| Field            | Type                  | Required | Meaning                                                                            |
| ---------------- | --------------------- | -------- | ---------------------------------------------------------------------------------- |
| `boardId`        | string                | optional | the board specified in the request URL |
| `at`             | number                | required | command clock in ms; replaced by server time when more than 5 minutes off          |
| `actorId`        | string or null        | optional | dropped by the validator; the command is attributed to the authenticated user      |
| `commandId`      | string                | optional | carried by the client; the endpoint's top-level `commandId` is the idempotency key |
| `activityIds`    | string[]              | optional | ids for the activity events this command appends, in append order                  |
| `boardUpdatedAt` | number                | optional | inverse-only override of `board.updatedAt`; dropped unless `inverse: true`         |
| `cardUpdatedAt`  | number                | optional | inverse-only override of the touched card's `updatedAt`; dropped unless inverse    |
| `inverse`        | boolean               | optional | marks an undo command; the server does not trust it for guard exemptions           |
| `cardActivity`   | `CardActivityEvent[]` | optional | inverse-only: the card feed as it was before the undone command                    |

## Action catalog

The command endpoint accepts every board-scoped action below. The four
aggregate-level actions are listed at the end and are rejected.

### Columns

| Action                  | Fields                                                                    | Meaning                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADD_COLUMN`            | `newColumnId` string, `title` string                                      | Creates a column. Title clamped to `LIMITS.columnTitle` (100). Ignored at `LIMITS.columnsPerBoard` (12) or on a duplicate id.                 |
| `RENAME_COLUMN`         | `columnId` string, `title` string                                         | Renames a column. Blank or unchanged title is a no-op.                                                                                        |
| `DELETE_COLUMN`         | `columnId` string                                                         | Removes the column and every card in it.                                                                                                      |
| `DUPLICATE_COLUMN`      | `columnId`, `newColumnId`, `newCardIds` string[], `title` string optional | Copies a column immediately to its right. A source card with no id at its position in `newCardIds` is not copied. Keeps the source WIP limit. |
| `MOVE_COLUMN`           | `columnId`, `fromIndex` number, `toIndex` number                          | Reorders columns with array-move semantics.                                                                                                   |
| `SORT_COLUMN`           | `columnId`, `sortBy` `"createdAt" \| "dueDate" \| "title" \| "priority"`   | Sorts the column's cards by the criterion. Dragging restores manual order.                                                                    |
| `SET_COLUMN_CARD_ORDER` | `columnId`, `cardIds` string[]                                            | Sets the column's card order outright. `cardIds` must be a permutation of the current ids, or the command is ignored.                         |
| `SET_COLUMN_WIP_LIMIT`  | `columnId`, `wipLimit` number optional                                    | Sets the column WIP limit; omitted or `undefined` removes it.                                                                                 |
| `SET_COLUMN_ACCENT`     | `columnId`, `accent` `{ type: "color" \| "gradient", value }` optional    | Sets the column accent from the card-cover palette; omitted removes it. Unknown values are rejected.                                         |
| `ARCHIVE_COLUMN_CARDS`  | `columnId`                                                                | Archives every card of the column in one step.                                                                                                |

### Cards

| Action              | Fields                                                                                    | Meaning                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `ADD_CARD`          | `newCardId`, `columnId`, `title`, `labelIds` string[] optional, `atIndex` number optional | Creates a card. `atIndex` is clamped to `[0, count]`; omitted appends. Only labels that exist on the board attach.                         |
| `UPDATE_CARD`       | `cardId`, `title` optional, `description` optional, `quiet` boolean optional              | Partial patch; set only changed fields. With `quiet: true`, `updatedAt` is not changed during per-keystroke edits. Empty description removes the field. The description is capped at `LIMITS.description` (64000). |
| `TOUCH_CARD`        | `cardId`                                                                                  | Commits the `updatedAt` timestamp after a burst of quiet edits.                                                                            |
| `DELETE_CARD`       | `cardId`                                                                                  | Removes the card.                                                                                                                          |
| `ARCHIVE_CARD`      | `cardId`, `archivedAt` number optional                                                    | Archives the card; `archivedAt` defaults to `at`.                                                                                          |
| `UNARCHIVE_CARD`    | `cardId`, `columnId` optional, `index` optional                                           | Restores an archived card; `columnId` defaults to the first column, omitted `index` appends. Respects the WIP limit.                       |
| `MOVE_CARD`         | `cardId`, `fromColumnId`, `fromIndex`, `toColumnId`, `toIndex`                            | Moves a card between columns or within one.                                                                                                |
| `DUPLICATE_CARD`    | `cardId`, `newCardId`, `title` optional                                                   | Copies a card right below the original, with fresh ids and timestamps, including fresh checklist/item ids. The copy starts unlinked. |
| `SET_CARD_DUE_DATE` | `cardId`, `dueDate` number optional                                                       | Sets the due date (Unix ms); `undefined` removes the field.                                                                                |
| `SET_CARD_PRIORITY` | `cardId`, `priority` `"blocker" \| "highest" \| "high" \| "medium" \| "low" \| "lowest"`  | Sets the priority. `"medium"` is the default and drops the field.                                                                          |
| `SET_CARD_ASSIGN`   | `cardId`, `assigneeId` string or null                                                     | Sets the assignee; `null` or a blank id clears it. The server requires an active board member.                                             |
| `CLAIM_CARD`        | `cardId`, `claimedBy` string or null, `leaseUntil` number or null                         | Takes a temporary work lease on the card. `claimedBy: null` releases it. A release is allowed to the live holder, the human owner of the account (a browser session releasing its own PAT/session claim) and a board ADMIN; another member or a second PAT of the same account answers `400` with `field: "action.claimedBy"`. Releasing never ends the agent session. A lapsed lease is free again. `leaseUntil` may not run more than `CLAIM_LEASE_MAX_MS` (24 h) past `at`. |
| `SET_CARD_TASK_SPEC`| `cardId`, `acceptanceCriteria` string[] optional, `definitionOfDone` string[] optional    | Sets the machine-readable task contract. Omit a field to leave it unchanged; an empty list clears it. ADMIN and MEMBER may write it; a VIEWER gets `403`. Items are trimmed, de-blanked, capped at `LIMITS.taskSpecItems` (50) × `LIMITS.taskSpecItem` (500). |
| `SET_CARD_LABEL`    | `cardId`, `labelId`, `on` boolean, `index` optional                                       | Attaches (`on: true`) or detaches a label. Absolute, not a toggle. Adding is capped at `LIMITS.labelsPerCard` (20).                        |
| `SET_CARD_COVER`    | `cardId`, `cover` optional                                                                | Sets the cover; `undefined` removes it. A cover is `{ "type": "color", "value": ... }` or `{ "type": "gradient", "value": ... }`.          |

### Epics

Use the epic’s internal ID in commands. The server assigns a number within
the board and returns the mapping in `epicIssueNumbers` when applicable.
A newly assigned owner must be an active board member.

| Action | Fields | Meaning |
| --- | --- | --- |
| `ADD_EPIC` | `epic` (`Epic`) | Creates an epic on the board. |
| `UPDATE_EPIC` | `epicId` and at least one of `title`, `description`, `ownerId`, `startDate`, `dueDate` | Sets only the supplied fields. Use `null` to clear any field except the title. |
| `SET_EPIC_STATUS` | `epicId`, `status` (`active` or `completed`) | Reopens or completes an epic without moving its cards. |
| `SET_CARD_EPIC` | `cardId`, `epicId` | Assigns a card to an active epic. Pass `null` to detach the card. |
| `DELETE_EPIC` | `epicId` | Deletes the epic and keeps its cards. |
| `RESTORE_EPIC` | `epic`, `index`, `inverse: true` | Restores an epic from the same board while the server retains its deletion record. |

### Labels

| Action            | Fields                                        | Meaning                                                                     |
| ----------------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| `ADD_LABEL`       | `label` (full `Label`: `{ id, name, color }`) | Adds a label. Ignored on a duplicate id or at `LIMITS.labelsPerBoard` (50). |
| `RENAME_LABEL`    | `labelId`, `name`                             | Renames a label. Blank falls back to the current name.                      |
| `SET_LABEL_COLOR` | `labelId`, `color` (`LabelColor`)             | Sets the label color. Same color is a no-op.                                |
| `DELETE_LABEL`    | `labelId`                                     | Removes the label and detaches it from every card.                          |

### Checklists

| Action                    | Fields                                            | Meaning                                                                            |
| ------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `ADD_CHECKLIST`           | `cardId`, `newChecklistId`, `title`               | Adds a checklist. Ignored at `LIMITS.checklistsPerCard` (20) or on a duplicate id. |
| `RENAME_CHECKLIST`        | `cardId`, `checklistId`, `title`                  | Renames a checklist.                                                               |
| `DELETE_CHECKLIST`        | `cardId`, `checklistId`                           | Removes a checklist.                                                               |
| `ADD_CHECKLIST_ITEM`      | `cardId`, `checklistId`, `newItemId`, `text`      | Adds an item. Ignored at `LIMITS.itemsPerChecklist` (100) or on a duplicate id. `text` is capped at `LIMITS.checklistItem` (500). |
| `SET_CHECKLIST_ITEM_DONE` | `cardId`, `checklistId`, `itemId`, `done` boolean | Checks or unchecks an item. Absolute, not a toggle.                                |
| `RENAME_CHECKLIST_ITEM`   | `cardId`, `checklistId`, `itemId`, `text`         | Renames an item.                                                                   |
| `DELETE_CHECKLIST_ITEM`   | `cardId`, `checklistId`, `itemId`                 | Removes an item.                                                                   |

### Links

| Action             | Fields                                                                                    | Meaning                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ADD_CARD_LINK`    | `cardId`, `linkId`, `targetCardId`, `linkType` `"blocks" \| "relates_to" \| "duplicates"` | Adds a link row on the source card. Guards: known cards, no self-link, one link per unordered pair, `LIMITS.linksPerCard` (50), and no `blocks` cycle. |
| `REMOVE_CARD_LINK` | `cardId`, `linkId`, `targetCardId`, `linkType`                                            | Removes one link row. `targetCardId` and `linkType` are redundant with the stored row so the inverse is computable from the command alone.             |

### Restore and inverse

These put back data that was deleted. They are **not** exempt from the
collection and WIP guards: the server checks the restore exactly like the
fresh add, and a client's `inverse: true` flag is not trusted. A refused undo
keeps its step in the history so the user can retry after making room. The
reducer still marks these actions with `inverse` and the inverse-only
timestamp overrides for local bookkeeping.

| Action                   | Fields                                                     | Meaning                                                                               |
| ------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `RESTORE_CARD`           | `card` (`Card`), `columnId` optional, `index` optional     | Puts a deleted card back with its content and position.                               |
| `RESTORE_COLUMN`         | `column` (`Column`), `index`, `cards` (`Card[]`)           | Puts a deleted column back with its cards, at its original position.                       |
| `RESTORE_LABEL`          | `label` (`Label`), `index`, `assignments` optional         | Puts a deleted label back, with its card assignments.                                 |
| `RESTORE_CHECKLIST`      | `cardId`, `checklist` (`Checklist`), `index`               | Puts a deleted checklist back on its card.                                            |
| `RESTORE_CHECKLIST_ITEM` | `cardId`, `checklistId`, `item` (`ChecklistItem`), `index` | Puts a deleted checklist item back.                                                   |
| `RESTORE_COLUMN_CARDS`   | `columnId`, `cardIds` string[], `cards` (`Card[]`)         | Writes `cards` back and sets the column order. The inverse of `ARCHIVE_COLUMN_CARDS`. |

### Board-level

| Action            | Fields          | Meaning                                                                                          |
| ----------------- | --------------- | ------------------------------------------------------------------------------------------------ |
| `RENAME_BOARD`    | `title`         | Renames the board. Title clamped to `LIMITS.boardTitle` (100). Allowed for `ADMIN` and `MEMBER`. |
| `SET_BOARD_WORKFLOW` | `workflow` object optional | Replaces (or clears, when omitted) the board workflow. ADMIN only; see “Board workflow”. |
| `SET_BOARD_COLUMN_STYLE` | `columnStyle` `"rail" \| "left" \| "wash" \| "title" \| "glow" \| "glass" \| "band" \| "dot" \| "signature"` optional | Sets the board-wide column accent shape; omitted restores `signature`. |
| `ARCHIVE_BOARD`   | `boardId`, `at` | Archives the board. `ADMIN` only; a non-`ADMIN` answers `403`.                                   |
| `UNARCHIVE_BOARD` | `boardId`, `at` | Brings an archived board back. `ADMIN` only; a non-`ADMIN` answers `403`.                        |

### Aggregate-level (rejected by the command endpoint)

These four actions are board create, import and delete. They are handled by
REST (`POST /boards`, `POST /boards/import`, `DELETE /boards/:id`) and are
rejected by the command endpoint with `400`:

| Action          | Fields                                |
| --------------- | ------------------------------------- |
| `RESTORE_BOARD` | `board` (`Board`), `boardId` optional |
| `IMPORT_BOARDS` | `boards` (`BoardState`)               |
| `ADD_BOARD`     | `board` (`Board`)                     |
| `REMOVE_BOARD`  | `boardId`                             |

## Touch labels

`touches` and the SSE frame use these labels to name the entities a command
wrote: `card:<id>`, `column:<id>`, `label:<id>`, `checklist:<id>`,
`checklistItem:<id>`, `epic:<id>`, `board:<id>`. An empty array means the command changed
nothing. A client uses `touches` to mark undo entries affected by another user’s
changes without comparing the entire board.

## Administrative variant

The master-account API exposes `POST /admin/boards/:id/commands` with the same
action shape. Its body is `AdminBoardCommandRequest`: `{ commandId? string,
action BoardAction }`. It is part of the separate administrative authentication system and
is out of scope for this page.
