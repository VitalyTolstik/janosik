# API reference

Set the OpenAPI `host` variable to the instance hostname, for example `boards.example.org`. The API base is `https://boards.example.org/api/v1`. Use `JANOSIK_URL=https://boards.example.org` for MCP. Only send credentials to your instance.

The Janosik backend is a NestJS service. This page describes the conventions
shared by all routes, then lists the top-level endpoint groups. Changes to board
content use the [Command API](commands.md); other operations, including comments
and attachments, use REST, documented in [REST endpoints](rest.md).

The machine-readable contract is available as an
[OpenAPI 3.1 document](../../../../contracts/openapi.yaml). It covers agent control, commands,
batches, plans, comments, attachments, membership, shares, activity, public
auth settings, password reset, notifications and the personal SSE stream.
This guide also covers sign-in, public share pages and the board SSE stream.
The `/admin` API is outside the public contract. See the [master console
guide](../admin/index.md) for administrative tasks.

## Base path and transport

Every route is served under the global prefix `/api/v1`. A route named
`POST /auth/login` in this reference is reached at
`POST /api/v1/auth/login`.

Requests and responses use JSON. Request bodies are limited to 256 KB by
default. Board import (`POST /boards/import`) accepts up to
`MAX_IMPORT_BYTES` (25 MB), while board commands
(`POST /boards/:id/commands`, `/boards/:id/commands/batch`, `/boards/:id/plans`, `/boards/:id/plans/apply`) and
administrative command routes accept up to `MAX_COMMAND_BODY_BYTES` (10 MB).
This allows large import envelopes and `RESTORE_*` snapshots to reach
validation without giving commands the import budget. Individual actions are
also limited to `MAX_COMMAND_BYTES` (2 MB) by the command service. A board
export above 25 MB (`MAX_BOARD_EXPORT_BYTES`) returns the same `413` with a
`pg_dump` hint instead of being truncated. If a body exceeds its limit, the
server returns `413` with `code: "payload_too_large"`.

File uploads use `multipart/form-data` with a single `file` part.

## Authentication

Authenticated user routes take a Bearer credential in the `Authorization` header:

```
Authorization: Bearer <access-token>
Authorization: Bearer jnk_<43 base64url chars>
```

The first is a short-lived JWT access token from the auth endpoints. The
second is a personal API token (PAT): a value whose `jnk_` prefix tells the
guard to authenticate it against the `ApiToken` table instead of the JWT
strategy. The route and action determine which credentials are accepted.

Attach `X-Agent-Session: <sessionId>` to attribute a PAT write to an agent
session. With `AGENT_REQUIRE_SESSION=true`, board writes using a PAT require
a current session. Reads, plan and rollback previews, and agent session
management do not require this header. The server verifies that the
session belongs to the same user, token and board and is still open,
then records `agentSessionId` on the command, comment or attachment.
A mismatch is `403 agent_session_invalid`; a closed session is
`403 agent_session_closed`. Sessions are created with
`POST /boards/:id/agent-sessions` (see [REST endpoints](rest.md#agent-sessions-and-attribution)).

### Token scopes

Every PAT has a capability preset. New keys default to `worker`. The owner can
change `scopePreset` in Account → API keys or through `PATCH /users/me/tokens/:id`
from a browser session. The preset is bounded by the owner's board role.

| Preset | Ordinary content write | Done transition | Destructive | Board administration |
| --- | --- | --- | --- | --- |
| `observer` | no | no | no | no |
| `worker` | yes | no | approval / `trustedCi` | no |
| `reviewer` | yes | yes | approval / `trustedCi` | no |
| `admin` | yes | yes | approval / `trustedCi` | yes |

`readOnly: true` limits any key to `observer` permissions. A board-scoped key cannot read or write another board,
create/import boards, or manage the account. A destructive action without
approval answers `409 approval_required` and applies nothing; the board policy
`destructive: "deny"` is a hard `403 destructive_denied` that even `trustedCi`
cannot bypass. See [Token scopes and the destructive gate](rest.md#token-scopes-and-the-destructive-gate).

Observers can start and end their own agent sessions, send heartbeats and
preview run rollbacks. These operations do not grant permission to change
board content or apply a rollback.

Share creation accepts either an absolute `expiresAt` or `expiresInHours`.
When both are supplied, the relative duration takes precedence. A non-null
`expiresAt` must still be valid ISO-8601. The expiry intent and the other
share options are part of the idempotency and approval fingerprints.
Changing them requires a new key or approval.

### Session-only routes

Use a browser access JWT for the routes in this table. When a PAT reaches the
session check, the server returns `403 pat_forbidden`. Rate limits and earlier
access checks still apply. For example, a `readOnly: true` key can get
`403 pat_read_only` on an account write before the session check.

| Area | Routes |
| --- | --- |
| Agent overview | `GET /agents/overview` |
| Leave a board | `DELETE /boards/:id/members/me` |
| Board policy | `GET` and `PATCH /boards/:id/agent-policy` |
| Approval decisions | `POST /boards/:id/approvals/:approvalId/decision` |
| Run rollback | `POST /boards/:id/runs/:runId/revert` when applying the rollback |
| Board and global pause | `POST /boards/:id/agents/pause`, `POST /boards/:id/agents/resume`, `POST /agents/pause-all`, `POST /agents/resume-all` |
| Agent-session pause | `POST /boards/:id/agent-sessions/:sessionId/pause`, `POST /boards/:id/agent-sessions/:sessionId/resume` |
| API keys | `GET` and `POST /users/me/tokens`, `PATCH` and `DELETE /users/me/tokens/:id`, `DELETE /users/me/tokens/:id/permanent` (revoked only), `POST /users/me/tokens/:id/pause`, `POST /users/me/tokens/:id/resume` |
| Profile and credentials | `PATCH /users/me`, `PATCH /users/me/avatar`, `POST /auth/password`, `POST /auth/email/change/request`, `POST /auth/email/change/confirm`, `POST /auth/oauth/:provider/link` |
| Account invitations | `GET /invitations`, `POST /invitations/:id/accept`, `POST /invitations/:id/decline` |
| Account export and deletion | `POST /users/me/export`, `GET /users/me/export/latest`, `GET /users/me/export/:id`, `GET /users/me/export/:id/download`, `POST /users/me/delete/request-code`, `DELETE /users/me` |
| Notifications | `GET /users/me/notifications`, `POST /users/me/notifications/:id/read`, `POST /users/me/notifications/:id/unread`, `POST /users/me/notifications/read-all`, `GET /users/me/events`, `GET` and `PATCH /users/me/notification-settings` |

Board roles and token scope still apply on routes that accept both credentials.
`POST /boards/:id/agent-sessions`, its heartbeat endpoint, and
`POST /boards/:id/approvals` require a PAT. The owning PAT or a board ADMIN
session can end an agent session. Either credential can preview a rollback
through `POST /boards/:id/runs/:runId/revert/preview` or `{ "dryRun": true }`
on the revert endpoint. Board-admin routes for listing and sending board
invitations accept a PAT with the `admin` preset.

The refresh token never appears in a response body. It rides an httpOnly
cookie named `refresh_token`, scoped to path `/api/v1/auth` with
`SameSite=Strict`. Only `POST /auth/refresh` and the other `/auth` routes that
need the caller's session read it.

The administrative authentication system uses a separate cookie (`admin_refresh_token`,
path `/api/v1/admin/auth`), a separate JWT audience (`janosik-admin`) and a
separate `typ` claim. A user token never authenticates an admin route, and an
admin token never authenticates a user route.

## Error envelope

REST errors share a common format. A version conflict returns a body like this.

```json
{
  "code": "version_conflict",
  "message": "The board changed since you read it",
  "retryable": false,
  "requestId": "3d0f2c7e-…",
  "currentVersion": 42,
  "conflict": "version",
  "versions": { "card:clx-1": 7 },
  "statusCode": 409
}
```

- `code` is a stable snake_case identifier; branch on it, not on `message`.
- `message` is an English fallback. The UI and MCP localize by `code`.
- `retryable` is always present. `true` means the request may be retried after
  `retryAfter` (seconds) or a short pause — a busy board, a rate limit, an
  idempotent request still running. For a write, reuse the same `commandId`
  (and REST `Idempotency-Key`); a `502`/`504` can follow an unkeyed write.
  Validation and permission errors are never retryable.
- `requestId` is the same value as the `X-Request-Id` response header; include
  it in a bug report.
- `currentVersion` is always present as a number or `null`. On a command
  conflict it is the board sequence (`max(Command.seq)`), not `Board.version`.
- `field` points at a rejected input, `details` carries extra context, and
  `limit`/`current` describe a semantic limit.
- `conflict` identifies the category (`version`, `wip`, `id` or `workflow`).
  For a blocked transition, `workflow` explains which rule prevented the move.
- `statusCode` matches the HTTP response status.
- `versions` on a `version` conflict holds the actual versions of the
  entities pinned by `ifMatchVersions` (`card:`, `column:`, `board:`). Merge
  them into the next attempt and retry the targeted card intent; no full
  board read is needed. WIP/workflow conflicts omit it.

`ValidationPipe` runs with `whitelist: true` and `transform: true`. An unknown
body field is stripped; a failed class-validator constraint is
`400 validation_failed`, with the individual messages in
`details.messages`.

| HTTP | `code` | Meaning |
| --- | --- | --- |
| `400` | `validation_failed` | body shape/field validation; `field` when known |
| `401` | `unauthorized` | missing, expired or invalid credentials |
| `403` | `forbidden` | not a member or no board role |
| `403` | `scope_denied` | the token preset does not allow the action |
| `403` | `pat_read_only` | the key has `readOnly: true` and cannot write |
| `403` | `destructive_denied` | board policy blocks destructive actions |
| `403` | `agent_paused` | agents are paused for the board/session/token |
| `403` | `agent_session_closed` | the `X-Agent-Session` session was already ended |
| `403` | `agent_session_required` | start a session and send `X-Agent-Session` on the write |
| `403` | `agent_session_stale` | refresh the session with a heartbeat before retrying |
| `403` | `agent_session_invalid` | the session is not owned by this token/user/board |
| `403` | `pat_required` | an agent-session start/heartbeat was called from a browser session |
| `403` | `pat_forbidden` | a personal API token called a [session-only route](#session-only-routes) |
| `403` | `approval_owner_mismatch` | the approval belongs to another token or session |
| `404` | `not_found` | unknown or soft-deleted resource |
| `409` | `version_conflict` | `ifMatch`/`ifMatchVersions`/policy CAS is stale; see `currentVersion` |
| `409` | `workflow_conflict` | workflow forbids the transition; see `workflow` |
| `409` | `id_conflict` | the id belongs to another board |
| `409` | `limit_exceeded` | WIP, collection, board, plan or run limit |
| `409` | `approval_required` | a destructive action needs a human approval; `approvalId`/`expiresAt` |
| `409` | `approval_expired` / `approval_mismatch` | the approval expired or the plan/hash differs |
| `409` | `approval_not_pending` / `approval_rejected` / `approval_cancelled` / `approval_consumed` | the request cannot be applied in that state |
| `409` | `run_conflict` / `run_expired` | the run is already reverted/being reverted, or its pre-images were swept |
| `409` | `idempotency_conflict` | the same `Idempotency-Key` was used with another body |
| `409` | `idempotency_in_progress` | the first request is running or its outcome is uncertain |
| `408` | `request_timeout` | the command was aborted before it could be applied; `X-RateLimit-Queued-Ms` reports the queue wait |
| `413` | `payload_too_large` | body/file over the route limit; see `limit` |
| `416` | `range_not_satisfiable` | an unsatisfiable `Range` on an attachment |
| `429` | `rate_limited` | wait `retryAfter` seconds, then retry |
| `429` | `login_backoff` | too many failed sign-ins; wait `retryAfter` seconds |
| `503` | `rate_limited` | insufficient board tokens or a full queue; `Retry-After` is set, retry the same `commandId` |
| `503` | `board_write_timeout` | the board write lock timed out; safe to retry |
| `503` | `service_unavailable` | maintenance or a transient outage; retry later |

An unexpected server failure is `500 internal_error` with a generic message and
no stack trace. The current code catalog is `ApiErrorCode` in the
[OpenAPI document](../../../../contracts/openapi.yaml). `code` is additive: a client must
tolerate an unknown code and fall back to the HTTP status.

Approval, pause and run errors describe the next action: stop and ask a human,
re-read the board, or do not retry the same request. They are intentionally
`retryable: false`; only `rate_limited`, `request_timeout`,
`board_write_timeout` and `idempotency_in_progress` are safe to retry
unchanged. `service_unavailable` is retryable too, but only with the same
`commandId` or REST `Idempotency-Key`: a `502`/`504` can follow an unkeyed
write.

## Versioning and concurrency

The API contract version is `"1"` (`info.version` in the OpenAPI document,
`server.apiVersion` in `GET /auth/me`). The server release is reported
separately as `server.version`; it changes without changing the contract.
Response fields are additive: a client must ignore unknown keys and unknown
error codes. Breaking changes would ship as a new `/api/v2` prefix.

Board writes use the command sequence for concurrency control. `GET
/boards/:id` returns `X-Board-Seq`; pass that number as `CommandRequest.ifMatch`
and optional per-entity versions as `ifMatchVersions`. A stale value answers
`409 version_conflict` with the current `seq` in `currentVersion` and the
actual entity versions in `versions`. The targeted card intents
(`/boards/:id/cards/:cardId/claim|move|context`, `PATCH
/boards/:id/cards/:cardId`) use `ifMatchVersions` for the one card and never
need a board read; `ifMatch = seq` remains the explicit full-board mode. This
is a body-level precondition: the API does **not** read the HTTP `If-Match`
header, and `Board.version` (entity version for `ifMatchVersions`) is not
mixed with `ifMatch`/`seq`. Board policy uses its own `agentPolicyVersion` CAS
token.

## Idempotency

The REST write operations `POST /boards`, `POST /boards/import`,
`POST /cards/:id/comments`, `POST /boards/:id/shares`,
`POST /cards/:id/attachments` and a `DUPLICATE_CARD` command accept an
`Idempotency-Key` header (8–128 characters from `A-Z a-z 0-9 _ -`). The
first successful response is stored for 24 hours:

```http
POST /api/v1/boards
Idempotency-Key: create-roadmap-2026-11-10
Content-Type: application/json

{ "title": "Roadmap" }
```

A retry with the same key and the same body returns the stored status/body and
does not create a second board. A different body with that key is
`409 idempotency_conflict`; a concurrent retry while the first request is still
running is `409 idempotency_in_progress` (`retryable: true`). Command-log writes
use `CommandRequest.commandId` for the same purpose; a duplicate `commandId`
with another payload is also `409 idempotency_conflict`. A failure known to
have rolled back releases its key. If the outcome is uncertain, the reservation
remains for up to 24 hours and retries return `idempotency_in_progress`; check
whether the operation took effect before using a new key.

## Rate limits

Two limiters run globally:

- A fixed window of `THROTTLE_LIMIT` requests per minute (default 300) per
  principal. An owner can change it at runtime from the master panel.
  `/health` is exempt.
- An optional per-authenticated-user budget, set from the master panel. The
  `/admin`, `/auth` and `/health` route groups are exempt from it.

The principal a request counts against is the user for a valid access token
(every tab and device of one account share a budget), the key for a personal
API token that has recently authenticated (each key has its own budget), and
the client IP for everything else: anonymous calls, unknown keys, expired
tokens. When `REDIS_URL` is set the counters live in Redis, so every node
shares them; without it each process counts on its own.

Individual auth routes add tighter `@Throttle` windows on top, counted the
same way: per IP on the anonymous routes, per user on the signed-in ones.

| Route                                | Limit                  |
| ------------------------------------ | ---------------------- |
| `POST /auth/register`                | 5 per minute per IP    |
| `POST /auth/password/reset/request` | 3 per hour per IP |
| `POST /auth/password/reset/confirm` | 10 per minute per IP |
| `POST /auth/login`                   | 5 per minute per IP    |
| `POST /auth/password`                | 5 per minute per user  |
| `POST /auth/email/change/request`    | 3 per hour per user    |
| `POST /auth/email/change/confirm`    | 5 per minute per user  |
| `POST /auth/verify-email`            | 10 per minute per user |
| `POST /auth/verify-email/resend`     | 3 per hour per user    |
| `GET /auth/oauth/:provider/start`    | 20 per minute per IP   |
| `POST /auth/oauth/:provider/link` | 5 per minute per user |
| `GET /auth/oauth/:provider/callback` | 20 per minute per IP   |

The public share API has its own per-token budget (see
[REST endpoints](rest.md)). A rejection answers `429`.

### Agent buckets and headers

Personal API tokens get three additional buckets on top of the global
principal window. Browser requests use the limits per user or IP address.

- **Per-agent-session** — `AGENT_SESSION_RATE_LIMIT` **weighted units** per
  minute (default: `max(600, live global limit)`) per `agentSessionId`. It
  applies when the request carries `X-Agent-Session`, a session id in the path
  or `?session=` on an SSE stream. A batch spends its command count here too,
  so this is a work budget, not a request count.
- **Per-token agent** — `AGENT_TOKEN_RATE_LIMIT` weighted units per minute
  (default: `max(600, ceil(live global limit / 4))`) per API key, likewise
  charged by a batch's command count. A key's own `rateLimitPerMinute` is a
  ceiling, not an exemption: the effective budget is
  `min(rateLimitPerMinute, derived share)`. Raising `THROTTLE_LIMIT` for a
  swarm therefore does not let a 100k/min key consume the whole board, while
  a lower explicit limit still tightens it.
- **Per-board** — `BOARD_RATE_LIMIT` weighted units per minute (default:
  `max(12000, 2 × live global limit)`) per board, shared by every PAT working
  on that board. It is a safety ceiling, not the per-agent budget. The bucket
  refills continuously rather than at a window boundary. `POST
  /boards/:id/commands` and its batch route wait up to
  `AGENT_COMMAND_QUEUE_MS` (default `1500`, maximum `30000`) for enough board
  tokens and queue capacity, then answer `503` with
  `code: "rate_limited"`, `Retry-After` and `X-RateLimit-Queued-Ms` (total time
  spent in the per-board queue, including the wait behind earlier commands;
  `0` when the depth/byte/chain cap rejects immediately). Reads and other routes
  answer `429`. `POST /boards/:id/plans/apply` is not queued and answers `429`
  immediately, but still spends its command count. A command refused this way
  was not applied, so retrying it with the same `commandId` stays idempotent.
- A batch or plan apply is charged by `commands.length` on the board, token
  **and session** budgets. The queue keeps at most 64 queued requests/batches, 32 MiB of
  serialized parsed request JSON (approximate for object overhead) and a
  bounded promise chain per board. A pinned `AGENT_*` budget is either `0`
  (auto) or at least `100`, so a valid 100-command batch can always fit.

A response carries the budget that counted the request:
`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`,
`X-RateLimit-Scope` (`token`, `session` or `board`),
`X-RateLimit-Queued-Ms` on a queued command/batch, the IETF-style
`RateLimit-Limit`/`RateLimit-Remaining`/`RateLimit-Reset` and, on `429` or a
queued `503`, `Retry-After`. `X-RateLimit-Reset` is Unix seconds when the
bucket is whole again (the fixed-window end, or a full board bucket);
`RateLimit-Reset` is seconds until the next admission for **this request's
weighted cost** (a 100-command batch waits for 100 tokens, not the next single
token; `0` while a board token is available, and the window end for fixed
buckets). When several buckets exist, the headers name
the tightest one, so a client that respects them will not be rejected by the
global window first. The `RateLimit-*` headers are bucket counters, not a
forecast of weighted work or a count of applied commands: a weighted agent
bucket reports its remaining units, and one batch can spend several at once.

A rejection uses the shared error envelope:

```json
{
  "code": "rate_limited",
  "retryable": true,
  "retryAfter": 42,
  "limit": 60,
  "scope": "session",
  "requestId": "…"
}
```

Use the `X-Request-Id` **response** header to locate a request in the
[diagnostic journal](../admin/monitoring.md). A retry is a different
HTTP request. To trace a logical action, also capture the command or run
identifier where applicable. Use the board and entity to follow later
edits to the same card. The journal stores structured outcomes and
attribution when available. Do not rely on raw payloads for diagnosis.
`GET /admin/traffic` provides aggregate telemetry for administrators.

Background jobs keep the same attribution: the `media`, `transcode` and
`exports` payloads carry an optional `attribution` object with `actorType`,
`actorId`, `boardId`, `apiTokenId`, `agentSessionId` and `runId` when the work
came from a request. The object contains opaque ids only — never an email,
file name, comment or card text.

### Login backoff

On top of the IP window, `POST /auth/login` backs off per account. Failures
are counted per normalized email whether or not an account exists, so the lock
reveals nothing about the address. The fifth failure locks the address for 30
seconds, and every further failure doubles the lock, up to 15 minutes. While
the lock holds, every login for that address answers `429`, even one with the
right password:

```json
{
  "message": "Too many failed sign-in attempts — try again in 30 s",
  "code": "login_backoff",
  "retryAfter": 30
}
```

A successful login clears the counter, and it also resets an hour after the
last failure. With `REDIS_URL` set the counter is shared across nodes.

## Maintenance mode

When an owner enables maintenance, the `MaintenanceGuard` answers every
public and user request with `503` and the configured message. The `/admin`,
`/auth` and `/health` paths stay reachable, so an owner can still log in
and switch maintenance off.

## Endpoint groups

| Group                 | Base path                                                  | Documented in                            |
| --------------------- | ---------------------------------------------------------- | ---------------------------------------- |
| Auth                  | `/auth`                                                    | this page                                |
| OAuth login           | `/auth/oauth`                                              | this page                                |
| Users and account     | `/users`                                                   | this page                                |
| Boards and members    | `/boards`                                                  | [REST endpoints](rest.md)                |
| Invitations           | `/invitations`                                             | this page                                |
| Commands              | `/boards/:id/commands`                                     | [Command API](commands.md)               |
| Realtime events (SSE) | `/boards/:id/events`                                       | [REST endpoints](rest.md)                |
| Presence              | `/boards/:id/presence`                                     | [REST endpoints](rest.md)                |
| Comments              | `/cards/:cardId/comments`, `/comments/:commentId`          | [REST endpoints](rest.md)                |
| Attachments           | `/cards/:cardId/attachments`, `/attachments/:attachmentId` | [REST endpoints](rest.md)                |
| Board shares (owner)  | `/boards/:id/shares`                                       | [REST endpoints](rest.md)                |
| Public shares         | `/share/:token`                                            | [REST endpoints](rest.md)                |
| Agent sessions        | `/boards/:id/agent-sessions`                               | [REST endpoints](rest.md#agent-sessions-and-attribution) |
| Agent overview | `/agents/overview` | [REST endpoints](rest.md#agent-overview) |
| Attention inbox | `/users/me/notifications`, `/users/me/notification-settings` | [Attention notifications](#attention-notifications) |
| Pause and stop-all    | `/boards/:id/agents/*`, `/agents/*`, `/users/me/tokens/:id/*` | [REST endpoints](rest.md#pause-and-kill) |
| Approvals             | `/boards/:id/approvals`                                    | [REST endpoints](rest.md#approvals)      |
| Plans                 | `/boards/:id/plans`, `/boards/:id/plans/apply`                        | [REST endpoints](rest.md#plans) and [Command API](commands.md) |
| Runs and rollback     | `/boards/:id/runs`                                         | [REST endpoints](rest.md#runs-and-rollback) |
| Board agent policy    | `/boards/:id/agent-policy`                                 | [REST endpoints](rest.md#board-agent-policy) |
| Activity feeds        | `/boards/:id/activity`, `/cards/:cardId/activity`          | this page and [REST endpoints](rest.md)  |
| Personal API tokens   | `/users/me/tokens`                                         | [REST endpoints](rest.md#personal-api-tokens) |
| Health                | `/health`                                                  | this page                                |
| Announcements         | `/announcements`                                           | this page                                |
| Master auth           | `/admin/auth`                                              | administrative authentication system, not covered here |
| Master API            | `/admin`                                                   | administrative authentication system, not covered here |

Administrative routes (`/admin`, `/admin/auth`) use a separate JWT audience
and cookie. Their API is outside the scope of this reference.

## Auth endpoints

| Method | Path                         | Auth           | Returns                                  |
| ------ | ---------------------------- | -------------- | ---------------------------------------- |
| `POST` | `/auth/register`             | none           | `AuthResponseDto`                        |
| `POST` | `/auth/login`                | none           | `AuthResponseDto`                        |
| `POST` | `/auth/refresh`              | refresh cookie | `AuthResponseDto`                        |
| `POST` | `/auth/logout`               | refresh cookie | `{ status: "ok" }`                       |
| `POST` | `/auth/password/reset/request` | none | `{ status: "ok" }` |
| `POST` | `/auth/password/reset/confirm` | none | `{ status: "ok" }` |
| `GET`  | `/auth/config`               | none           | `AuthConfigResponse`                     |
| `GET`  | `/auth/me`                   | user           | `AuthMeResponseDto`                      |
| `POST` | `/auth/password`             | session        | `{ status: "ok" }`                       |
| `POST` | `/auth/email/change/request` | session        | `{ expiresAt: number, queued: boolean }` |
| `POST` | `/auth/email/change/confirm` | session        | `AuthResponseDto`                        |
| `POST` | `/auth/verify-email`         | user           | `{ user: AuthUserDto }`                  |
| `POST` | `/auth/verify-email/resend`  | user           | `{ expiresAt: number, queued: boolean }` |

`user` accepts an access token or a personal API token; `session` accepts
only an access token from a browser sign-in (see
[Session-only routes](#session-only-routes)).

`register`, `login` and `refresh` set the refresh cookie and return
`{ accessToken, user }`. `email/change/confirm` returns a fresh
`{ accessToken, user }` but deliberately leaves the caller's refresh cookie
unchanged. `register` also sends a 6-digit confirmation code to the address.

### Register

`POST /auth/register` body:

| Field         | Type   | Required | Constraints                         |
| ------------- | ------ | -------- | ----------------------------------- |
| `email`       | string | required | valid email; trimmed and lowercased |
| `password`    | string | required | 8 to 100 characters                 |
| `displayName` | string | optional | at most 50 characters               |

Returns `AuthResponseDto` and sets the refresh cookie. A duplicate address
answers `409`.

### Login

`POST /auth/login` body:

| Field      | Type   | Required | Constraints                         |
| ---------- | ------ | -------- | ----------------------------------- |
| `email`    | string | required | valid email; trimmed and lowercased |
| `password` | string | required | at most 100 characters              |

No minimum length is enforced on login: a short password answers `401` like
any other wrong credential. Returns `AuthResponseDto`. Repeated failures for
one address trigger the [login backoff](#login-backoff).

### Refresh and logout

`POST /auth/refresh` reads the `refresh_token` cookie and returns a fresh
`AuthResponseDto`. `POST /auth/logout` revokes the session and clears the
cookie, returning `{ status: "ok" }`.

### Config

`GET /auth/config` is public. A default instance with open registration and
SMTP enabled can return the following response.

```json
{
  "allowRegistration": true,
  "allowPublicShares": true,
  "docsBaseUrl": null,
  "limits": { "boards": null, "importBytes": 26214400 }
}
```

`allowRegistration` requires the registration flag and either enabled SMTP
or first-account bootstrap. Without SMTP, bootstrap requires
`ALLOW_BOOTSTRAP_USER=true` and an empty user database. `allowPublicShares`
reports the effective public-share flag. `limits.boards` is the per-user board
cap (`null` means unlimited), and `limits.importBytes` is the maximum board
import body size in bytes.

### Password reset

`POST /auth/password/reset/request` takes `{ "email": "user@example.com" }`
and allows 3 requests per hour per IP. With SMTP enabled, requests with a valid email
address get the same `200 { "status": "ok" }` whether a code was sent or
suppressed. Enabled accounts with a verified email and a password are
eligible. The email contains a one-time code valid for 15 minutes. Requests
within an account's one-minute cooldown leave its existing code in place.
With SMTP disabled the request returns `503 service_unavailable`.

`POST /auth/password/reset/confirm` takes `{ email, code, newPassword }` and
allows 10 requests per minute per IP. Supply the 32-character lowercase
hex code and a password of 8–100 characters. Both endpoints trim and
lowercase the email. An invalid or expired code returns `400 validation_failed`.
Success consumes the code, revokes the account's refresh sessions and API
tokens, and returns `200 { "status": "ok" }`.

### Me

`GET /auth/me` returns the authenticated user's `AuthUserDto` plus
`impersonatedBy`: the master's id when the access token is a support
(impersonation) session, otherwise `null`, including for API tokens. With a
personal API token the response also carries `token` (`ApiTokenIdentityDto`,
never a secret or hash); a browser session gets `token: null`. Both return `session: null`.

### Password change

`POST /auth/password` body:

| Field             | Type   | Required            | Constraints            |
| ----------------- | ------ | ------------------- | ---------------------- |
| `currentPassword` | string | password accounts   | at most 100 characters |
| `oauthProof`      | string | OAuth-only accounts | fresh OAuth access token |
| `newPassword`     | string | required            | 8 to 100 characters    |

Session-only: a personal API token answers `403` with `code: "pat_forbidden"`.
An OAuth-only account proves the first-password operation with a fresh
OAuth-issued access token (`oauthProof`) instead of `currentPassword`; a
password JWT or a stale token answers `401` with `code:
"oauth_proof_invalid"`. Returns `{ status: "ok" }`. The refresh cookie
identifies the caller's session, which stays signed in; every other session
is revoked, and so is every personal API token of the account.

### Email change

Both email-change routes are session-only. `POST /auth/email/change/request`
requires confirmation of the new address, plus the current password for an
account that has one. Body:

| Field             | Type   | Required          | Constraints                         |
| ----------------- | ------ | ----------------- | ----------------------------------- |
| `newEmail`        | string | required          | valid email; trimmed and lowercased |
| `currentPassword` | string | password accounts | at least 1 character                |

An OAuth-only account may omit `currentPassword` (an empty string is also
accepted). Returns `{ expiresAt, queued }` and sends a 6-digit code to the
new address. When e-mail delivery is not configured the route answers `503`.

`POST /auth/email/change/confirm` body:

| Field  | Type   | Required | Constraints      |
| ------ | ------ | -------- | ---------------- |
| `code` | string | required | exactly 6 digits |

On success the address is swapped and every other refresh session is
revoked. The caller's refresh cookie stays valid and is not replaced; the
response carries a fresh access token (`AuthResponseDto`) for the same
session.

### Email verification

`POST /auth/verify-email` body:

| Field  | Type   | Required | Constraints      |
| ------ | ------ | -------- | ---------------- |
| `code` | string | required | exactly 6 digits |

Returns `{ user }` with `emailVerifiedAt` set. `POST /auth/verify-email/resend`
sends a fresh code and returns `{ expiresAt, queued }`.

### Two-factor authentication

User accounts have no second factor. A 6-digit code (email confirmation, email
change) is an out-of-band confirmation, not a login factor. Two-factor
authentication exists only on the master-account login: the admin login body
accepts an optional `totpCode`. See the administrative authentication system.

## OAuth login

| Method | Path                             | Auth | Returns                             |
| ------ | -------------------------------- | ---- | ----------------------------------- |
| `GET`  | `/auth/oauth/providers`          | none | `{ providers: OAuthProviderDto[] }` |
| `GET`  | `/auth/oauth/:provider/start`    | none | `302` to the provider               |
| `POST` | `/auth/oauth/:provider/link` | browser session | `201 { redirectUrl: string }` |
| `GET`  | `/auth/oauth/:provider/callback` | none | `302` to the UI                     |

`start` and `callback` are browser navigations. The `link` endpoint takes
`{ password }` for the current account, sets the OAuth state and link cookies,
and returns the provider URL for the browser to open. `providers` lists
only enabled providers; each entry is `{ id, label }` with `id` one of
`google` or `yandex`.

`start` sets an httpOnly `SameSite=Lax` state cookie scoped to
`/api/v1/auth/oauth` and redirects to the provider. It accepts an optional
`returnTo` for a supported route within the app, such as a board, card or agent
link. `callback` validates the state, sets a refresh cookie on success, and
redirects to the saved route or the app root. On failure it adds
`authError=oauth_failed` to that destination. The explicit `link` flow returns
to the app root.

The server normalizes the provider's email before matching an account.

- A new address creates an account without a Janosik password if registration
  is open and the instance allows it.
- A provider already linked to an enabled account can sign in to that account.
- For a confirmed account with a password, a matching email alone does not
  link a new provider. Sign in with the password and open
  [Account → Security](../user-guide/account.md#security) to start the
  authenticated `POST /auth/oauth/:provider/link` flow.

If a matching account had never confirmed its email, the server removes its
password, revokes refresh sessions and personal API tokens, and deletes
pending verification and email-change codes before linking the provider.
The account then uses OAuth for sign-in. `POST /auth/password` can set its
first password without `currentPassword`.

## Users and account

Profile writes, exports, account deletion and token management require a
[browser session](#session-only-routes). User avatar reads accept either
credential.

A personal API token can be scoped when created: `boardId` limits
it to one board, `readOnly: true` refuses content writes (`403 pat_read_only`),
and `rateLimitPerMinute` gives it its own weighted-unit budget, capped at the
derived per-token share (over the budget answers `429`). Values are `1` to
`100000`; a value below `100` cannot admit a 100-command batch, because a batch
spends its command count against the token budget.

| Method   | Path                    | Returns                   |
| -------- | ----------------------- | ------------------------- |
| `PATCH`  | `/users/me`             | `AuthUserDto`             |
| `PATCH`  | `/users/me/avatar`      | `AuthUserDto`             |
| `GET`    | `/users/:userId/avatar` | image bytes               |
| `GET`    | `/users/me/tokens`      | `UserTokenDto[]`          |
| `POST`   | `/users/me/tokens`      | `CreateUserTokenResponse` |
| `PATCH`  | `/users/me/tokens/:id`  | `UserTokenDto`            |
| `DELETE` | `/users/me/tokens/:id`  | `{ status: "ok" }`        |
| `DELETE` | `/users/me/tokens/:id/permanent` | `{ status: "ok" }` |

`PATCH /users/me` body:

| Field         | Type           | Required | Constraints                                              |
| ------------- | -------------- | -------- | -------------------------------------------------------- |
| `displayName` | string or null | optional | at most 50 characters; `null` clears it                  |
| `avatarColor` | string or null | optional | one of `USER_AVATAR_COLORS`; `null` restores the default |
| `notifyDigest` | boolean       | optional | `false` opts out of scheduled digests and due reminders   |
| `notifyAttention` | boolean    | optional | `false` opts out of immediate attention e-mails; the in-app inbox is unaffected |
| `notifyMentions`  | boolean    | optional | `false` opts out of mention e-mails only; the in-app inbox is unaffected |

Only provided keys are written.

`PATCH /users/me/avatar` is `multipart/form-data` with a single `file` part.
The image is at most 2 MB (`LIMITS.avatarSize`). Returns the updated user.

`GET /users/:userId/avatar` streams the avatar image to any authenticated
user. Blob names are unique per upload, so the response is cacheable
aggressively. If the user has no avatar, the server returns `404`.

`POST /users/me/tokens` body:

| Field                | Type           | Required | Constraints                                                                    |
| -------------------- | -------------- | -------- | ------------------------------------------------------------------------------ |
| `name`               | string         | required | at most 50 characters                                                          |
| `expiresAt`          | string or null | optional | ISO-8601; must be in the future; omitted means 90 days; `null` means no expiry |
| `boardId`            | string or null | optional | scope to one board the owner is a member of; `null`/omitted means every board  |
| `readOnly`           | boolean        | optional | when true content writes answer `403 pat_read_only`; observer control operations remain available |
| `rateLimitPerMinute` | integer or null | optional | 1 to 100000; `null`/omitted means no per-token limit                          |
| `scopePreset`        | string         | optional | `observer`, `worker`, `reviewer` or `admin`; omitted means `worker`; the API enforces it and an invalid value is refused |
| `trustedCi`          | boolean        | optional | enables destructive actions without approval, unless the board policy is `destructive: "deny"`; omitted means `false` |

Returns `{ token, apiToken }`. The plaintext `token` appears exactly once;
only `apiToken` metadata is returned afterwards. `GET /users/me/tokens` lists
metadata (never the plaintext). `PATCH /users/me/tokens/:id` edits `name`,
`boardId`, `readOnly`, `rateLimitPerMinute`, `scopePreset`, `trustedCi` or `journalRead`.
Omitted fields keep their value, `null` clears the board/rate scope, an
Observer or read-only key cannot enable `trustedCi`, and every change is
audited with before/after values. The validation whitelist strips `expiresAt`
and the stored expiry stays unchanged. The owner edits metadata from a browser
session. Editing a revoked token returns `409 token_revoked`. `DELETE /users/me/tokens/:id` revokes
one and returns `{ status: "ok" }`. `DELETE /users/me/tokens/:id/permanent`
removes an already revoked key's record (`409 token_active` while active,
`404` for a foreign id) without deleting its command, session, run, activity
or security-audit history. Changing the password revokes every token
of the account. Enable `journalRead` only for agents that need to
[diagnose their own MCP requests](rest.md#connection-diagnostics).
The token DTO also carries `scopePreset`, `trustedCi`, `journalRead`,
`individualPausedAt`/`stopAllPausedAt` (and their `*By` fields), computed
`paused`, and `effectiveTokenScope` (`observer` when `readOnly` is true).
`GET /auth/me` with a PAT adds the same non-secret identity as `token`.

## Attention notifications

Approvals, agent blocker/handoff comments, expired card claims and the operator
board cap produce a deduplicated in-app attention event. The same event is also
e-mailed to its human audience — active board ADMINs for approvals and blocked
agents, the requester/decision actor for a decision or expiry, the claimant and
ADMINs for an expired claim, and the account itself for a quota warning —
unless that account set `notifyAttention: false`. Mention e-mails use the
separate `notifyMentions` switch; turning `notifyAttention` off does not mute
mentions, and turning `notifyMentions` off does not mute operational mail. The
in-app row is always written. API tokens are never recipients, and events for
boards the caller no longer belongs to are hidden.

| Method | Path | Returns |
| ------ | ---- | ------- |
| `GET` | `/users/me/notifications?boardId=&category=&unreadOnly=&cursor=&limit=` | `AttentionNotificationPage` |
| `POST` | `/users/me/notifications/:id/read` | `AttentionNotificationDto` |
| `POST` | `/users/me/notifications/:id/unread` | `AttentionNotificationDto` (idempotent undo) |
| `POST` | `/users/me/notifications/read-all` | `{ updated, counts }`; body `{ boardId?, category? }` |
| `GET` | `/users/me/notification-settings` | `NotificationSettingsDto` |
| `PATCH` | `/users/me/notification-settings` | `NotificationSettingsDto`; body `{ notifyDigest?, notifyAttention?, notifyMentions? }` |

Every route requires a browser session.
The list is newest-first with an opaque `at:id` cursor and an `unreadCount`.
Pass `nextCursor` unchanged to fetch an older page. Malformed cursors and
timestamps outside the supported date range return `400 bad_request`.
`category` accepts `all` (default), `mentions`, `approvals` or `system`; an
unknown value returns `400 bad_request`. Each DTO carries a derived `category`
(`mention`, `approval` or `system`), and the page also returns unread `counts`
for all four tabs. Counts use the same board scope but are not narrowed by the
selected category or `unreadOnly`, so a single request can render every tab
badge and `counts.all` equals `unreadCount` for the default filter.
`unreadCount` follows the board and category filter.
`boardId` requires live membership.

### Read model and mark-on-open

A plain left click on a notification row marks it read **before** navigating:
call `POST /users/me/notifications/:id/read`, then follow the row's deep link.
Cmd/Ctrl/middle click deliberately skips that call so the row stays unread in
the newly opened tab. If the read call fails, navigation still proceeds; the
next list request or poll reconciles the row. `POST .../:id/unread` is the
undo used by the full-page row menu. Repeating either call is idempotent;
foreign rows and rows from boards the caller has left return `404`.

`read-all` accepts an optional `boardId` and `category`
(`all`/`mentions`/`approvals`/`system`). Only rows in that board/category
scope change, unknown categories return `400`, and a board the caller cannot
access returns `403`. The response is `{ updated, counts }`: `updated` is `0`
on a repeated call, and `counts` is the remaining unread breakdown for the
request's board scope, not narrowed by the category, so one response can
refresh every tab.

Event types are `approval.requested`,
`approval.decided`, `approval.cancelled`, `approval.consumed`,
`approval.expired`, `agent.blocked`, `agent.needs_human`, `comment.mention`,
`card.assigned`, `claim.expired`, `quota.exceeded` and `token.revoked` (owner
only). A
`comment.mention` row tells a mentioned board member who mentioned them, on
which card and board, with a short excerpt and a deep link to the comment; the
immediate e-mail omits the comment text. A `card.assigned` row tells the new
assignee about one or more cards assigned in the same command batch. The batch
is coalesced into one row per assignee, the last assignment per card wins (a
later unassign notifies nobody), and assigning a card to yourself is skipped.
Its payload carries `assigneeId`, `cardIds` and the assigning actor's
display name in `actorName` when known, plus `cardId` for a single card;
the inbox opens that card or, for a batch, the board filtered with
`f.assignee=<assigneeId>`. The scheduled digest also
includes undigested attention categories once per recipient; immediate
attention e-mail does not block the approval or comment request that produced
it.

## Invitations

A board invitation is a pending membership row (`acceptedAt: null`). It grants
no access until accepted. Every route is behind user auth and is session-only:
a personal API token answers `403 pat_forbidden`, so an agent cannot
list or accept its owner's invitations.

| Method | Path                       | Returns                |
| ------ | -------------------------- | ---------------------- |
| `GET`  | `/invitations`             | `BoardInvitationDto[]` |
| `POST` | `/invitations/:id/accept`  | empty body, `200`      |
| `POST` | `/invitations/:id/decline` | empty body, `200`      |

`GET /invitations` lists the caller's pending, non-expired invitations,
newest first. `accept` stamps `acceptedAt`, so the board then appears in
`GET /boards`. `decline` deletes the row. An expired invitation cannot be
accepted: the row is dropped and the call answers `409`. An unknown or
someone else's invitation answers `404`.

Invitations are addressed to a mailbox, so they wait for the account to prove
it owns one. Until the email is confirmed, `GET /invitations` returns an empty
list and `accept` answers `403`; after confirmation the pending invitations
appear as usual.

## Activity feeds

Readable by every member, VIEWER included.

| Method | Path                      | Returns            |
| ------ | ------------------------- | ------------------ |
| `GET`  | `/boards/:id/activity`    | `ActivityFeedPage` |
| `GET`  | `/cards/:cardId/activity` | `ActivityFeedPage` |

Both accept `?cursor=` (opaque) and `?limit=`. The default limit is 50, the
maximum is 100; a limit outside `1` to `100` answers `400`. Entries are
newest-first; `nextCursor` is `null` at the end. The board feed merges the
command log with `Activity` rows; the card feed is scoped to one card.

## Health

`GET /health` is the liveness probe. It performs no database or Redis I/O
and returns `200` with `{ "status": "ok" }` when the process responds.

`GET /health/ready` is the readiness probe. It checks the database and, when
configured, Redis. The result is cached for a few seconds. Both probes are
exempt from the global rate limit.

```json
{ "status": "ok", "db": "up", "redis": "up" }
```

When `REDIS_URL` is unset, `redis` is `disabled`. If the database or a configured
Redis is unavailable, readiness returns `503` with `status: "error"` and the
dependency states (`up` or `down`) in the same top-level `{status, db, redis}`
report. Other API errors use the standard error envelope.

## Announcements

| Method | Path                    | Auth | Returns             |
| ------ | ----------------------- | ---- | ------------------- |
| `GET`  | `/announcements/active` | user | `AnnouncementDto[]` |
| `POST` | `/announcements/{id}/dismiss` | user | `AnnouncementDismissResponse` |

Returns the in-app announcements addressed to the signed-in user. A
signed-out visitor gets nothing. Each item carries its current `version`.

`POST /announcements/{id}/dismiss` closes one announcement for the signed-in
user. The body is `{ "version": <AnnouncementDto.version> }`. Read state is
stored server-side per user, so it survives a new device, browser or session
and does not leak to another account in the same browser. A stale version
answers `409` with `currentVersion` (the announcement was edited); refetch
`/announcements/active` and dismiss the new version. An unknown, inactive,
out-of-window or unaddressed announcement answers `404`, so the route never
reveals announcements the caller cannot see. Editing an announcement bumps
its version, which shows it again to users who dismissed the previous one.
