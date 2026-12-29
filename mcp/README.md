# @janosik/mcp

An [MCP](https://modelcontextprotocol.io) server for [Janosik](https://github.com/VitalyTolstik/janosik),
the self-hosted Kanban board. It lets an AI agent — Claude, Cursor, VS Code,
opencode, Codex or any other MCP client — read and drive a board with a
personal API key: find the work that is ready to pick up, create and move cards,
claim one with a self-expiring lease so competing claims are rejected, set its
machine-readable task contract, comment with a typed kind, tick checklists,
assign people and link cards. Writes can be pinned to the board version they
read when they use the command API (compare-and-set), so a concurrent edit is
refused. Member and share-link tools are opt-in; agent-session tools are in the
default set. The full catalog has 94 tools in 16 groups. The default configuration enables 13 groups.

Board-content edits go through the command log the UI uses and stream live
to board viewers. MCP edits do not enter the UI's local undo stack; use
unarchive tools or explicit compensating edits to correct them. Comments, attachments, board
creation/import/deletion, membership, shares and account changes use separate
API routes. Activity records identify the user and whether a command came
from a human session or an API key. A key can be scoped to one board, carry an
owner-editable scope preset (`observer`, `worker`, `reviewer`, `admin`), be made
read-only, and have its own per-minute rate limit. Its scope never raises the
board role.

> **Companion skill.** The tools are the "hands"; the
> [`janosik` skill](https://github.com/VitalyTolstik/janosik/blob/main/skills/janosik/SKILL.md) is the "behaviour" — when to
> comment, how to fill a card, and how to return a card with evidence when a bug
> turns up. Install it alongside this server.

## Quick start

For Janosik 1.1.61, use Node.js 24 and run `npx -y @janosik/mcp@1.1.61 --help`.
In the [client examples](#connect-a-client), set `command` to `npx` and
`args` to `["-y", "@janosik/mcp@1.1.61"]` for stdio. Keep the environment
settings and restart your client. Ask it to list boards to confirm access.

### Build from source

Use Node.js 24 and a checkout of the [Janosik repository](https://github.com/VitalyTolstik/janosik)
at the same revision as your instance. From the repository root, run
`npm ci` and `npm run build:mcp`. Replace the sample path in `args` with the
absolute path to `mcp/dist/index.js` on the machine running the client.
The commands below use this build. For an isolated installation, pack the
same revision into a new directory and install it there.

```sh
client=$(mktemp -d)
npm pack -w mcp --pack-destination "$client"
npm install --prefix "$client" --ignore-scripts "$client"/janosik-mcp-*.tgz
echo "$client/node_modules/@janosik/mcp/dist/index.js"
```

Use the printed absolute path in `args`. Keep the installation in a private,
persistent directory for regular use. Restart the MCP client, confirm the
server version and read a board before attempting a change.

### Compatibility

Use `@janosik/mcp` 1.1.61 with Janosik 1.1.61 for the matching tool set and quota messages.
The HTTP API remains at `/api/v1`. A server without `/agent-diagnostics/logs`
requires an upgrade for own-log lookup. Changing an API key cannot add
a missing endpoint. The MCP protocol has its own version.

With `JANOSIK_MCP_TOOLSETS=all`, 1.0.0 exposes 94 tools compared to 87 in
0.6.0. The additions are `janosik_list_deleted_board_items`,
`janosik_get_epic`, `janosik_list_comment_revisions`,
`janosik_list_agent_sessions`, `janosik_get_agent_session`,
`janosik_reattach_session` and `janosik_find_own_logs`.
The default set has 83 tools. Access to own logs also requires the account
toolset, permission on the key and the original diagnostic connection.

### Connect a client

1. In Janosik, open **Account → API keys** and create a key (it starts with
   `jnk_`). Choose its board scope, scope preset (`Worker` for ordinary content
   writes, `Reviewer` to enter Done, `Admin` for board administration),
   read-only setting, trusted-CI flag, rate limit and expiry for this agent.
   Copy it now — it is shown once.
2. Point your MCP client at the server with these variables:

   | Variable           | Example                      | Meaning                                                                                                                                                |
   | ------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `JANOSIK_URL`      | `https://boards.example.com` | Origin of your running instance (e.g. `http://localhost:3000` when you run from source).                                                               |
   | `JANOSIK_TOKEN`    | `jnk_…`                      | The personal API key.                                                                                                                                  |
   | `JANOSIK_PUBLIC_ORIGIN` | `https://boards.example.com` | Optional HTTP(S) browser origin for share links, without a path. Defaults to `JANOSIK_URL`. |
   | `JANOSIK_APP_BASE` | `/app`                       | Set `/app` to build board links for the self-host image. Leave empty for a root-mounted UI. Keep `JANOSIK_URL` at the origin. |

   `JANOSIK_URL`, `JANOSIK_TOKEN` and `JANOSIK_APP_BASE` also accept the flags
   `--url`, `--token` and `--app-base` respectively.
   Prefer `env` for the token: a `--token` flag shows up in the local
   process list.

The MCP server does not create or install a key for you. It reads
`JANOSIK_TOKEN` when it starts and sends that key as a Bearer credential on
each API call. To rotate it, create a replacement in the app, update the MCP
client's environment, restart the MCP server, then revoke the old key in the
app. The token list, creation and revocation API routes require a browser user
session and return 403 to a personal API key.

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "janosik": {
      "command": "node",
      "args": ["/absolute/path/to/janosik/mcp/dist/index.js"],
      "env": {
        "JANOSIK_URL": "https://boards.example.com",
        "JANOSIK_APP_BASE": "/app",
        "JANOSIK_TOKEN": "jnk_…"
      }
    }
  }
}
```

### Codex and OpenCode

**Codex.** Set `JANOSIK_TOKEN` in the environment of the process that starts
Codex. Add the following entry to [your personal configuration](https://developers.openai.com/codex/mcp/)
in `~/.codex/config.toml`, replacing the example origin. If you already have
a Janosik entry, edit it in place.

```toml
[mcp_servers.janosik]
command = "node"
args = ["/absolute/path/to/janosik/mcp/dist/index.js"]
env_vars = ["JANOSIK_TOKEN"]

[mcp_servers.janosik.env]
JANOSIK_URL = "https://boards.example.com"
JANOSIK_APP_BASE = "/app"
```

Restart Codex, run `/mcp` and ask the agent to list the boards it can read.
See the [OpenCode configuration](https://opencode.ai/docs/mcp-servers/)
for the command array and `environment` fields.

## Shared Streamable HTTP gateway

The stdio server is the right shape for one developer's desktop client. For a
swarm of agents on one host it is the wrong shape: every client starts its own
Node process (100+ MB each). The package also ships a **separate Streamable
HTTP gateway** (`janosik-mcp-http`) that serves many MCP sessions from one
process, with no database and no shared credential.

Each MCP client connects to the same URL and sends its own personal key:

```
POST https://mcp.example.com/mcp
Authorization: Bearer jnk_…
Content-Type: application/json
Accept: application/json, text/event-stream
```

Successful MCP POSTs return an SSE stream (`text/event-stream`), including
ordinary tool calls; the gateway sends `: keepalive` comments while a tool
such as `janosik_wait_for_work` is still running. Gateway-level errors
(authentication, admission, limits, shutdown) are ordinary JSON bodies.
Configure a reverse proxy with buffering off and a read timeout above the
longest tool call. GET opens the optional server-to-client SSE stream; DELETE
terminates the session. SSE responses use the MCP SDK's
`Cache-Control: no-cache, no-transform` plus `X-Accel-Buffering: no`; gateway
JSON errors and `/health`/`/ready` use `no-store`.

`JANOSIK_TOKEN` may be **absent**; the gateway never uses a shared key. If it
is **present and non-empty**, it is ignored and the gateway logs a warning
(without the value). On `initialize`, after local admission and the strict
sessionless body cap, the gateway validates the presented key with a cheap
authenticated API read (`/api/v1/auth/me` by default), so a fabricated bearer
string cannot consume the global session cap; invalid keys get `401`, API rate
limits get `429` with `Retry-After`, and an API outage gets `503`. Every new
session performs one validation; only a cached invalid fingerprint skips the
call. A retryable `429`/`503` adds at most `AUTH_RETRY_ATTEMPTS - 1` more calls
when its `Retry-After` is within `AUTH_RETRY_MAX_DELAY_MS` (default: 2 total
attempts). At most `AUTH_MAX_IN_FLIGHT` (default 64) distinct validations run
at once; excess keys get `503 auth_busy` + `Retry-After`. The key is then bound
to that session's SHA-256 fingerprint and
required (and checked in constant time) on every later request. A different
key on the same `Mcp-Session-Id` gets `403 token_mismatch`; a request with no
key at all gets `401`. Sessions are independent: one session's
`JanosikClient` and board observations never cross into another.

Admission is checked locally before `/api/v1/auth/me` and before reading the
request body: a global cap, a per-key cap (default `min(50, MAX_SESSIONS)`),
per-IP and per-token-fingerprint initialize buckets, and a bounded negative
cache of invalid fingerprints. Body reads have **two separate budgets**:
sessionless initialize reads are capped strictly at 256 KiB with their own
per-IP (default 4) and global (default 32; ~8 MiB) gates, while session-bound
tool bodies use a per-token gate (default 4) with a separate global backstop
(default 16; ~256 MiB). An initialize flood across many IPs therefore cannot
consume the session body gate, though CPU, network, API validation and the
global session cap remain shared; each body class only answers `503 body_busy`
+ `Retry-After` within its own budget. The normal body cap still applies to
every POST. Both gates share one explicit read deadline (default 8 s): a
stalled body is reset and its slot released independently of Node's request
checker, so a slow large upload must fit that deadline (raise it and the
memory budget together if needed). After parsing, the slot stays held until
`handleRequest` **and every tool promise started by that POST** settle; a
client disconnect does not release it while a detached handler still holds
its arguments (handlers are not cancelled). `/health` reports
`bodyReads.session` and `bodyReads.initialize` active/max counters plus
`timeoutMs`. JSON-RPC batches are rejected with `400 batch_not_supported`
rather than charging one slot for up to 100 tool calls. Concurrent
initializes for one key share one validation call. A `429` from the gateway
for initialize is `initialize_rate_limited`; `503 session_limit` and other
503s carry `Retry-After`. The default per-key limits are **10 initialize
attempts/min and `min(50, MAX_SESSIONS)` live sessions**: a key that
legitimately needs the per-key session cap must raise
`JANOSIK_MCP_HTTP_INIT_RATE_LIMIT_PER_TOKEN` (or create them over several
minutes). The API's own IP throttle still applies to first-time keys:
raise the API `THROTTLE_LIMIT` (and the gateway's
`JANOSIK_MCP_HTTP_INIT_RATE_LIMIT`) for a large
simultaneous first-time swarm, and put the gateway behind a trusted proxy so
`TRUST_PROXY`/`JANOSIK_MCP_HTTP_TRUST_PROXY` see real client addresses.

**Sessions are in-memory.** A gateway restart drops every session; clients
must initialize again. If you run more than one replica, use a session-affine
proxy or accept reconnects; there is no shared session store. A session with
no request is closed after `JANOSIK_MCP_HTTP_SESSION_IDLE_MS`, a request in
flight or an open SSE stream is never swept, and `MAX_SESSIONS` /
`MAX_SESSIONS_PER_TOKEN` bound the process.

```bash
# from a checkout: `dist/http.js` is the npm-style external-dependency build
npm run build -w mcp
JANOSIK_URL=http://localhost:3000 \
JANOSIK_MCP_HTTP_HOST=0.0.0.0 \
JANOSIK_MCP_HTTP_PORT=8080 \
node mcp/dist/http.js
```

Alternatively, build the gateway from the root of the Janosik checkout.
Choose one method per port. Set `JANOSIK_URL` to the API origin reachable
from the container and `JANOSIK_PUBLIC_ORIGIN` to the address used by the
browser, without `/app`. The example uses Docker Desktop. On Linux, replace
`host.docker.internal` with a reachable host address.

```bash
docker build -f mcp/Dockerfile -t janosik-mcp .
docker run --rm -p 127.0.0.1:8080:8080 --stop-timeout 20 \
  -e JANOSIK_URL=http://host.docker.internal:3000 \
  -e JANOSIK_PUBLIC_ORIGIN=https://boards.example.com \
  -e JANOSIK_APP_BASE=/app janosik-mcp
```

To use the Compose profile instead, run the following in your installation directory.

```bash
docker compose --profile mcp up -d
# endpoint: http://127.0.0.1:8080/mcp
```

A remote MCP client configuration uses a URL and headers instead of a command
(the exact key names differ by client; this is the common shape):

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

The gateway exposes `GET /health` (liveness, no auth) and `GET /ready`
(readiness: the API's `/api/v1/health/ready` must answer). `/ready` does
**not** validate an MCP key; it only reports API reachability (cached). Both
endpoints return `Retry-After` on `503`. MCP requests use `POST`/`GET`/`DELETE`
on `JANOSIK_MCP_HTTP_PATH` (default `/mcp`). During SIGTERM drain, unknown
paths still answer `404` and disallowed origins `403`; other MCP requests get
`503 shutting_down` + `Retry-After` while active calls finish.

| Variable | Default | Meaning |
| --- | --- | --- |
| `JANOSIK_MCP_HTTP_HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` in a container. |
| `JANOSIK_MCP_HTTP_PORT` | `8080` | Bind port. |
| `JANOSIK_MCP_HTTP_PATH` | `/mcp` | MCP endpoint path; `/health` and `/ready` are reserved. |
| `JANOSIK_MCP_HTTP_MAX_SESSIONS` | `500` | Global live-session cap; excess initializes get `503` + `Retry-After`. |
| `JANOSIK_MCP_HTTP_MAX_SESSIONS_PER_TOKEN` | `min(50, MAX_SESSIONS)` | Per-key session cap; set `0` to explicitly disable the second limit. |
| `JANOSIK_MCP_HTTP_INIT_RATE_LIMIT` | `600` | Initialize attempts per client IP per minute; `0` disables. |
| `JANOSIK_MCP_HTTP_INIT_RATE_LIMIT_PER_TOKEN` | `10` | Initialize attempts per token fingerprint per minute; `0` disables. |
| `JANOSIK_MCP_HTTP_NEGATIVE_CACHE_TTL_MS` | `60000` | Bounded cache of invalid fingerprints; `0` disables. |
| `JANOSIK_MCP_HTTP_NEGATIVE_CACHE_MAX_ENTRIES` | `1000` | Negative-cache entry bound. |
| `JANOSIK_MCP_HTTP_AUTH_RETRY_ATTEMPTS` | `2` | Total key-validation attempts, including the first. |
| `JANOSIK_MCP_HTTP_AUTH_RETRY_MAX_DELAY_MS` | `1000` | Do not retry in-request when the API asks for a longer `Retry-After`. |
| `JANOSIK_MCP_HTTP_AUTH_MAX_IN_FLIGHT` | `64` | Maximum distinct key validations in flight; excess initializes get `503 auth_busy`. |
| `JANOSIK_MCP_HTTP_SESSION_IDLE_MS` | `300000` | Close a session with no request for this long. |
| `JANOSIK_MCP_HTTP_SESSION_SWEEP_MS` | `30000` | Idle sweeper interval. |
| `JANOSIK_MCP_HTTP_ALLOWED_ORIGINS` | empty | Browser origins allowed to call the gateway; empty rejects every browser `Origin`. |
| `JANOSIK_MCP_HTTP_MAX_BODY_BYTES` | `16777216` | JSON-RPC request body cap for all POSTs; over it gets `413`. |
| `JANOSIK_MCP_HTTP_INIT_MAX_BODY_BYTES` | `min(262144, MAX_BODY_BYTES)` | Strict sessionless/initialize body cap, checked before buffering; over it gets `413`. |
| `JANOSIK_MCP_HTTP_MAX_CONCURRENT_BODY_READS` | `16` | Global backstop for session-bound body reads; at 16 MiB each this is ~256 MiB. |
| `JANOSIK_MCP_HTTP_MAX_CONCURRENT_BODY_READS_PER_TOKEN` | `min(4, MAX)` | Per-token session-bound body reads; one token cannot starve the session gate. |
| `JANOSIK_MCP_HTTP_MAX_CONCURRENT_INIT_BODY_READS` | `32` | Separate sessionless/initialize global budget (~8 MiB at the 256 KiB cap). |
| `JANOSIK_MCP_HTTP_MAX_CONCURRENT_INIT_BODY_READS_PER_IP` | `min(4, MAX_CONCURRENT_INIT_BODY_READS)` | Per-IP sessionless body reads; one IP cannot starve the init gate. |
| `JANOSIK_MCP_HTTP_BODY_READ_TIMEOUT_MS` | `8000` | Destroy a stalled body read and release its slot independently of Node's checker. 8 s may be too short for a slow 16 MiB upload; raise it with the memory budget. |
| `JANOSIK_MCP_HTTP_READY_URL` | `${JANOSIK_URL}/api/v1/health/ready` | Upstream readiness probe; no token is sent. |
| `JANOSIK_MCP_HTTP_READY_CACHE_MS` | `5000` | Cache for the readiness probe (`0` = every request probes). |
| `JANOSIK_MCP_HTTP_READY_TIMEOUT_MS` | `3000` | Readiness probe timeout. |
| `JANOSIK_MCP_HTTP_AUTH_URL` | `${JANOSIK_URL}/api/v1/auth/me` | Key-validation call made once per initialize. |
| `JANOSIK_MCP_HTTP_AUTH_TIMEOUT_MS` | `3000` | Key-validation timeout. |
| `JANOSIK_MCP_HTTP_SSE_KEEPALIVE_MS` | `15000` | SSE keep-alive interval; `0` disables it. |
| `JANOSIK_MCP_HTTP_REQUEST_TIMEOUT_MS` | `60000` | Time allowed to receive a request; not a tool deadline. Long tool responses are kept alive by SSE. |
| `JANOSIK_MCP_HTTP_HEADERS_TIMEOUT_MS` | `60000` | Node headers timeout. |
| `JANOSIK_MCP_HTTP_TRUST_PROXY` | `0` | Trusted proxy hops from the right of `X-Forwarded-For` (`0`–`16`). `true` means one hop. `0` ignores XFF entirely. |
| `JANOSIK_MCP_HTTP_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`; logs are JSON and never contain keys. |
| `JANOSIK_MCP_HTTP_SHUTDOWN_GRACE_MS` | `10000` | Drain window on SIGTERM/SIGINT before force-closing sockets. |

**Memory budget.** A body slot is held until `handleRequest` and every tool
handler started by that POST settle, not just until the body is read, because
the parsed body remains referenced while the handler runs. Worst case is
16 × 16 MiB = 256 MiB of retained session bodies plus 32 × 256 KiB = 8 MiB of
initialize bodies. During parsing the raw chunk buffers and JSON strings can
add roughly one more copy, so Compose raises `mem_limit` to 2048m: 1 GiB V8
heap + ~2× the gate budgets, leaving headroom. The per-token/per-IP caps and 8 s
deadline keep one client from consuming either global gate; raise the
deadline for slow large uploads. Lowering a global body limit clamps the
unset per-token/per-IP default. Tune body gates, deadline and `mem_limit`
together; `MAX_SESSIONS` and the validation bucket stay separate shared
limits.

**Cold-start tuning.** A 500-key first-time swarm from one IP needs the init
body gates (default 4 per IP / 32 global), validation in-flight cap (64) and
API `THROTTLE_LIMIT` raised together; otherwise some initializes get
`body_busy`, `auth_busy` or API `429` and must retry.

Compose maps `PUBLIC_ORIGIN` to `JANOSIK_PUBLIC_ORIGIN` for links returned
by the optional `shares` tools. API requests, key validation and readiness
continue to use `JANOSIK_URL` by default. Setting a public origin does not
enable sharing or add a browser origin to the gateway allowlist.

`JANOSIK_MCP_TOOLSETS`, `JANOSIK_MCP_READONLY`, `JANOSIK_APP_BASE` and the
filesystem settings are shared with the stdio server. The gateway container
has no host filesystem mount by default, so attachment upload/download should
stay off unless you deliberately add a volume.

**Security checklist.** Put the gateway behind TLS (a reverse proxy or
private network) and never expose it unauthenticated. Keep the Compose
`JANOSIK_MCP_BIND_ADDRESS` on `127.0.0.1` unless a trusted proxy fronts it.
Set `JANOSIK_MCP_HTTP_ALLOWED_ORIGINS` only for a trusted
browser client. It does not log authorization headers or request bodies.
MCP SSE responses use the SDK's `no-cache, no-transform` (plus
`X-Accel-Buffering: no`); JSON errors and health/readiness use `no-store`.
The per-session idle expiry, caps, buckets and negative cache are resource
guards, not an authorization boundary: the Janosik API still enforces each
key's scopes, roles and rate limits. In Compose the published port is bound to
`127.0.0.1`; a host proxy forwards to `127.0.0.1:8080`, while clients use the
public `https://…/mcp` URL. Do not use the container name or internal port in
client configuration. Raise API `THROTTLE_LIMIT`, proxy body/time limits and
the gateway's `JANOSIK_MCP_HTTP_INIT_RATE_LIMIT` before a large first-time
swarm; 500 new keys
inside one minute exceed a `THROTTLE_LIMIT` of 300.

The `mcp` package test suite includes a mock-upstream smoke that creates 100
then 500 real HTTP sessions in one process, calls a tool at the cap, and
checks that 20 MiB of SSE tool results leaves no SDK stream mappings behind.
On the development host 500 sessions used about 800 MB RSS (one process, not
500 × 100 MB) including the retained-body tests. The gateway container bundles the SDK and Zod into one file, so
its image is ~350 MB rather than a ~571 MB dependency tree. See
`mcp/src/http-server.test.ts`.

## Tools

Tools come in groups. The default set works the board, agent sessions,
approvals, plans and run inspection; the groups that change _who_ can see a
board or expose the account identity are opt-in:

| Variable / flag                          | Effect                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JANOSIK_MCP_TOOLSETS` / `--toolsets`    | Comma-separated groups. Default: `boards,columns,cards,labels,checklists,links,comments,activity,attachments,sessions,approvals,plans,runs`. Opt-in: `members`, `shares`, `account`. `all` enables everything; `default,members` extends the default. The removed `invitations` name is accepted as a no-op with a warning. |
| `JANOSIK_MCP_READONLY=1` / `--read-only` | Register only tools that never change anything — for an agent that watches and reports.                                                                                                                                                                                                                                     |

In read-only mode, `janosik_export_board`, `janosik_get_card`,
`janosik_get_run` and `janosik_get_approval` still return inline responses.
Their `outputPath` option is refused because it writes a local file.

Data tools take `response_format: "markdown"` (default) or `"json"`. A JSON
response that would exceed the size budget is refused with a hint (read one
column with `janosik_get_board`'s `columnId`, export to a file) rather than
truncated into JSON that does not parse.

For `janosik_get_card`, `janosik_get_run` and `janosik_get_approval`, pass
`outputPath` (for example, `details.json`) to save the complete JSON document
when it exceeds the 25,000-character tool response budget. The file contains
the same authorized data as the inline JSON response. The tool returns
`{ ok: true, outputPath }` with the resolved path. File output requires
`JANOSIK_MCP_ALLOW_FS=1` and write-enabled MCP mode. Relative paths resolve
against `JANOSIK_MCP_FS_ROOT` when set, otherwise against the MCP server's
working directory. Existing files are never overwritten.

Successful command-log mutations return `structuredContent` with `ok: true`,
`seq` and `runId` (`null` when no run was recorded). A batch returns the
highest sequence from its results and the batch run ID. Use `seq` as
`expectedVersion` only when you deliberately want the full-board
`ifMatch = seq` mode; `claim_card`, `move_card` and `update_card` already pin
the one card they touch. The result may also carry `resourceId` or
`approvalId`. Failed calls keep
`isError: true` and carry `structuredContent` with `ok: false`, the API `code`,
`retryable`, `requestId` and conflict details.

A quota refusal carries `details.quota` with a metric, scope, unit and any
counters the caller may see. MCP returns the refusal immediately. A temporary
quota returns HTTP 429 with a wait time in `retryAfter` seconds. Wait at least
that long before retrying. The `X-Janosik-Quota: 1` response header prevents
automatic retries even when the response body is truncated.

For ordinary transport throttling (`429 rate_limited` and queued
`503 rate_limited`), MCP makes up to four attempts with the same `commandId`.
It adds jitter to the requested delay and caps each pause at eight seconds.
At the cap it waits 7.4 seconds plus up to 600 milliseconds of jitter.

When a write may have succeeded but its response was lost, MCP returns
`unknown_write_outcome` with `retryable: false`. Read the affected resource
before making another change. If it is safe to repeat that operation, reuse the
same arguments and the original `idempotencyKey` or supported `commandId`.
MCP includes the REST key in the error even when it generated the key for you.
A `version_conflict` on a targeted action carries the actual entity `versions`;
the MCP server refreshes only that card and retries (up to three times).
Re-read the board only for a tool invoked with an explicit `expectedVersion`,
and stop on `approval_required`.
The REST-backed writes (`create_board`, `duplicate_card`, `add_comment`,
`create_share`, `upload_attachment`) accept an optional `idempotencyKey` so a
tool-call retry returns the first result instead of creating a second one.

**Boards** — `janosik_list_boards`, `janosik_get_board`,
`janosik_create_board`, `janosik_rename_board`, `janosik_archive_board`,
`janosik_list_deleted_board_items`,
`janosik_unarchive_board`, `janosik_delete_board`, `janosik_export_board`,
`janosik_import_board`, `janosik_get_workflow`

Create an empty board by omitting `template`. The shipped IDs are
`product-launch`, `sprint`, `personal`, `content-calendar`, `hiring`,
`bug-tracker` and `starter`. Pass `templateLocale` (`en` or
`ru`), `templateDate` (`YYYY-MM-DD`), and `templateUtcOffsetMinutes` for the
same result as in the app. A successful response includes the board ID.

`janosik_list_deleted_board_items` shows deletion and retention times.
Restore an eligible item from **Board menu → Data & backups → Recently
deleted → Restore**. Archive is available through the normal archive tools.

On a large board, pass `limit` or `cursor` to `janosik_get_board` to read one
page at a time instead of the whole aggregate — see **Paginating a large board**
below for the full contract and the traversal loop.

**Columns** — `janosik_create_column`, `janosik_rename_column`,
`janosik_move_column`, `janosik_duplicate_column`, `janosik_sort_column`,
`janosik_set_column_wip_limit`, `janosik_set_column_accent`, `janosik_clear_column`,
`janosik_delete_column`

**Cards** — `janosik_create_card`, `janosik_get_card`, `janosik_update_card`,
`janosik_move_card`, `janosik_duplicate_card`, `janosik_set_card_priority`,
`janosik_set_card_assignee`, `janosik_set_card_due_date`,
`janosik_set_card_cover`, `janosik_claim_card`, `janosik_release_card`,
`janosik_set_card_task_spec`,
`janosik_archive_card`, `janosik_unarchive_card`,
`janosik_delete_card`, `janosik_search_cards`, `janosik_list_ready_cards`,
`janosik_wait_for_work`

**Epics** (boards toolset) — `janosik_create_epic`, `janosik_update_epic`
(edit, complete or reopen), `janosik_delete_epic` (soft delete, admin preset).
Use `janosik_get_board` with `detail: "summary"` and `response_format: "json"`
to read epic IDs and board-wide progress. Pass `epicId` to read one epic and
its cards across columns. The `columnWip` response field contains `current` and
`limit` for columns with a WIP limit. It counts all active cards in each column
even when reading one epic. Set `epicId` on card create or update, or pass null on
update to clear membership. A card's raw JSON can keep the epic ID after a
soft delete. Resolve membership against the live `board.epics` list.
Deletion keeps the cards in their columns and
requires human approval by default. An admin token marked Trusted CI can
skip approval when the board policy allows it.

Use `janosik_get_epic` with board and ID, a short key, or a board link
containing `epicKey` or `epic`. If a short key exists on several boards,
choose the intended board. Read the cards with paged `janosik_get_board`
using the returned epic ID.

**Labels** — `janosik_list_labels`, `janosik_create_label`,
`janosik_rename_label`, `janosik_set_label_color`, `janosik_delete_label`,
`janosik_set_card_label`

**Checklists** — `janosik_add_checklist`, `janosik_rename_checklist`,
`janosik_add_checklist_item`, `janosik_set_checklist_item_done`,
`janosik_rename_checklist_item`, `janosik_delete_checklist_item`,
`janosik_delete_checklist`

**Links** — `janosik_add_card_link`, `janosik_remove_card_link`

**Comments** — `janosik_list_comments`, `janosik_add_comment`,
`janosik_delete_comment`, `janosik_list_comment_revisions`. The latter reads
the authorized edit history. Pass `cardId` to verify the parent, and follow
`next_cursor`. An oversized revision can be saved using `outputPath`.

**Members** (opt-in: `members`) — `janosik_list_members`, `janosik_invite_member`,
`janosik_update_member`, `janosik_remove_member`

**Shares** (opt-in: `shares`) — `janosik_list_shares`, `janosik_create_share`,
`janosik_update_share`, `janosik_refresh_share`, `janosik_revoke_share`
If refreshing a snapshot returns `approval_required`, wait for the existing
request to be approved. Repeat `janosik_refresh_share` with the same board and
share IDs and the returned approval ID, for example
`{"boardId":"board-1","shareId":"share-1","approvalId":"approval-1"}`.

**Activity** — `janosik_board_activity`, `janosik_card_activity`

**Attachments** — `janosik_list_attachments`, `janosik_upload_attachment`,
`janosik_download_attachment`, `janosik_delete_attachment`

**Agent sessions** — `janosik_list_agent_sessions` and
`janosik_get_agent_session` read sessions visible to the board member.
`janosik_start_session`, `janosik_heartbeat`, `janosik_reattach_session`,
`janosik_end_session`. Start before the first write and keep using the same
MCP connection. Send a heartbeat about once a minute with the current card
and progress. End the session after your final writes. For an uncertain
start, repeat it with the same arguments and `idempotencyKey`. On reconnect
with a known session ID, reattach with the same API key. Verify the current
card, claim and pending approval before resuming. Paused sessions stay paused.

**Approvals** — `janosik_request_approval`, `janosik_list_approvals`,
`janosik_get_approval`, `janosik_wait_for_decision`,
`janosik_cancel_approval`. There is deliberately no decide tool: approval is a
human, session-only action.

**Plans** — `janosik_plan_changes`, `janosik_apply_plan`. Preview a bulk or
multi-step edit as a dry run (canonical `planHash`, diff, warnings, conflicts),
then apply exactly those commands and that hash atomically. A destructive plan
needs a human approval and is then applied once; 100 commands / 50 card creates
is the per-plan limit. Large previews return a `previewId` and `planHash`
instead of repeating the whole plan. To inspect changes, call
`janosik_plan_changes` with that ID and `section: "diff"`, `"conflicts"`,
`"warnings"` or `"commands"`. Continue with `nextOffset`. If a single
item is too large, join its `itemJson` fragments using `nextItemOffset`
before moving to the next item. Apply with the same `previewId` and
`planHash` in the same MCP connection. A reference expires after 10 minutes
or may be evicted under load. Run the preview again when it is unavailable.
With local writes enabled, pass a new `outputPath` to save the complete JSON.

**Runs** — `janosik_list_runs`, `janosik_get_run`,
`janosik_preview_run_revert`. A run groups a PAT batch, a single destructive
PAT command or a plan apply for audit and rollback. The preview is a dry run
with conflicts; applying a revert is a human board-ADMIN action in the browser,
so there is no MCP apply tool.

**Account** (opt-in: `account`)

| Tool | Purpose |
| --- | --- |
| `janosik_whoami` | Read token identity, scope and pause state. |
| `janosik_find_own_logs` | Look up a support code from this MCP connection, with up to 50 entries per page. Pass `nextCursor` as `cursor` with the same code and board to continue. The key owner can enable **Read own diagnostic logs** in the API-key editor. |

The journal result contains no instance-wide counters or records from other
connections. Use the same connection while diagnosing a call. Pass an optional `boardId` to look up events in another active board session belonging to this connection. The HTTP
gateway provides a support code in `X-Request-Id` and the tool result metadata
`janosik/requestId`. Stdio writes structured diagnostics to stderr and keeps
stdout for MCP messages. In stdio, `janosik/requestId` identifies the latest
API response only when it belongs to the same diagnostic session as the
result. A session change can leave this field empty. `janosik/localRequestId`
identifies the call across its API attempts and its final SDK result, including
local refusals before any API request.

The private administrator journal groups the tool's requests under one
`X-Operation-Id`. Each wire attempt gets a separate `X-Attempt-Id`, sent
only to the configured Janosik API. A command retry keeps its original
command ID. Free-form command IDs are represented by a digest in the journal.
A confirmed HTTP status can appear alongside an interrupted response if the
connection closed before the client finished reading the body.

### Paginating a large board

A full-board response is one unbounded document: on a large board it can exceed
the 25 000-character tool budget, and downloading the whole aggregate for every
read also loads the server. `janosik_get_board` therefore takes an optional page
request. Passing `limit` (1–100, default 20) or `cursor` switches to the page
contract. **Omitting both returns the full board.**

Ask for the first page:

```json
{ "tool": "get_board",
  "arguments": { "boardId": "b1", "limit": 20, "detail": "summary",
                 "response_format": "json" } }
```

The page answer is `{ board, cards, page, seq }` (plus `columnWip` when any
column has a WIP limit):

```json
{
  "board": {
    "id": "…", "title": "…",
    "columns": [
      { "id": "…", "title": "Backlog", "count": 37, "archivedCount": 0,
        "wipLimit": null }
    ],
    "labels": [], "epics": [],
    "createdAt": 0, "updatedAt": 0
  },
  "cards": [
    { "id": "…", "title": "…", "columnId": "…", "priority": "medium",
      "labelIds": [], "checklist": { "done": 0, "total": 4 },
      "descriptionChars": 1200, "archived": false }
  ],
  "page": {
    "limit": 20, "count": 20, "total": 95, "has_more": true,
    "next_cursor": "…", "detail": "summary",
    "scope": { "columnId": null, "epicId": null, "includeArchived": false },
    "reduced_card_ids": []
  },
  "seq": 123,
  "read_model": "v1"
}
```

- **`board` is the whole-board overview on every page** — every column with its
  live `count`, `archivedCount` and `wipLimit`. Pages also carry labels and
  epics, which can be limited when the page exceeds the budget. `cards` is
  only this page.
- **Traverse** by passing `page.next_cursor` back as `cursor` until it is
  `null`. `page.count` is how many cards the page holds, `page.total` how many
  the whole scoped board has, and `has_more` mirrors `next_cursor !== null`.
  Page order is stable: columns in board order, then cards in column order,
  then the archive (newest archived first) when `include_archived` is set. A
  full walk visits every card exactly once — no gaps, no duplicates — on a
  stable board.
- **Keep the scope constant.** The cursor is bound to the board plus
  `columnId` / `epicId` / `include_archived`. Reuse it with the same filters for
  the whole walk; changing `detail` or `limit` between pages is allowed, but
  changing `columnId`, `epicId` or `include_archived` with the same cursor
  returns `invalid_cursor`, including in the archive. The same applies if
  the cursor lacks a required filter or its column was deleted during the
  scan. Restart the scan without a cursor.

**Budget.** Every page — JSON *and* markdown — fits the 25 000-character tool
budget. When a page would overflow, it keeps only labels and epics referenced
by its cards or scope, and leaves out the workflow if needed.
`page.omitted_metadata` reports omitted label and epic counts and whether the
workflow was omitted. If that still leaves a page too large, the reader halves
it and rebuilds it, so
`next_cursor` always points exactly after the last card actually returned and
`page.limit` reports the *effective* page size (it can be smaller than the
`limit` you asked for, and `page.count` can be lower — that is normal, just
follow `next_cursor`). A `detail: "full"` page is capped at 50 cards by the
server's detail-batch limit. If a single full card cannot fit even on its own
page, it is returned as a summary and named in `page.reduced_card_ids`. Read it
with `janosik_get_card`. If that response also exceeds the budget, pass
`outputPath` to save the complete JSON on a write-enabled MCP server with
`JANOSIK_MCP_ALLOW_FS=1`.

**Consistency.** Cursors pin the command sequence and the read model's
content revision. If the board changes between pages or while a page is
assembled, MCP returns `board_changed`. Discard the prior pages and restart
without a cursor. If a response reports `page.scan_consistency: "unverified"`,
restart the scan before relying on the result as a complete list.

**Fallbacks.** `epicId` reads and servers without the board read model page over
the aggregate (`read_model: "local"`). These cursors check the sequence and the
ordered card IDs and locations (`page.scan_consistency: "sequence"`).

**Markdown pages** carry the same traversal in less space: the column overview,
the page's cards grouped by column (an `Archived` section for archived cards)
and a footer `showing X of Y · next_cursor = …`. Use `response_format: "json"`
when you need the structured `board`/`page` fields.

## Common flows

Tool arguments are ordinary JSON. The server returns human-readable text plus
`structuredContent`; names below omit the `janosik_` prefix.

Each block shows a separate call. List boards first, replace `b1` with your
board ID, start a session and use a column ID returned by `get_board`.
The optional `whoami` call requires the `account` group.

```json
{ "tool": "list_boards", "arguments": {} }
```

```json
{ "tool": "start_session", "arguments": { "boardId": "b1", "name": "First task" } }
```

```json
{ "tool": "get_board", "arguments": { "boardId": "b1", "limit": 20, "detail": "summary" } }
```

```json
{ "tool": "create_card",
  "arguments": { "boardId": "b1", "columnId": "col1", "title": "Fix login" } }
```

`whoami` returns `{ user, token, session, server }`; `server.version` is the
live release and `server.apiVersion` is `"1"`. `create_card` returns
`{ ok: true, resourceId, issueKey, seq, runId }`; `issueKey` is the human key
(`JC-001`) that `get_card`, board summaries and `search_cards` also expose.

**Plan / apply.** Preview a bulk edit, then apply exactly the returned commands
and hash:

```json
{
  "tool": "plan_changes",
  "arguments": {
    "boardId": "b1",
    "commands": [
      {
        "commandId": "cg-001",
        "action": {
          "type": "ADD_CARD",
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
          "priority": "high"
        }
      }
    ]
  }
}
```

`plan_changes` returns `planHash`, `plan`, `diff`, `warnings`, `conflicts` and
`canApply` and writes nothing. Pass the JSON preview's `plan.commands` and
`planHash` to `apply_plan`, which returns `{ seq, runId, planHash, results }`.
Add `approvalId` when the preview requires approval.

**Approval.**

```json
{ "tool": "request_approval",
  "arguments": { "boardId": "b1", "kind": "destructive",
    "plan": { "schemaVersion": 1, "boardId": "b1", "commands": [
      { "commandId": "cg-del-1", "action": {
          "type": "DELETE_CARD", "cardId": "card-1" } } ] } } }
```

```json
{ "tool": "wait_for_decision",
  "arguments": { "boardId": "b1", "approvalId": "apr-1", "timeoutSeconds": 60 } }
```

```json
{ "tool": "get_approval", "arguments": { "boardId": "b1", "approvalId": "apr-1" } }
```

`request_approval` returns a pending `approval` and applies nothing. A human
board ADMIN approves in the browser; `wait_for_decision` polls up to 60 seconds
per call and can be repeated until the approval expires.

**Runs.**

```json
{ "tool": "list_runs",
  "arguments": { "boardId": "b1", "kind": "plan", "limit": 20 } }
```

```json
{ "tool": "get_run", "arguments": { "boardId": "b1", "runId": "run-1" } }
```

```json
{ "tool": "preview_run_revert",
  "arguments": { "boardId": "b1", "runId": "run-1" } }
```

`preview_run_revert` returns `{ dryRun: true, run, conflicts, canRevert }` and
writes nothing. Applying a rollback is a human board-ADMIN action in the
browser; no MCP tool exposes it.

**Sessions.**

```json
{ "tool": "start_session",
  "arguments": { "boardId": "b1", "name": "nightly-fix", "model": "agent-x" } }
```

```json
{ "tool": "heartbeat",
  "arguments": { "boardId": "b1", "sessionId": "sess-1", "status": "active" } }
```

```json
{ "tool": "end_session",
  "arguments": { "boardId": "b1", "sessionId": "sess-1", "status": "completed" } }
```

The client attaches `X-Agent-Session` to later writes. Heartbeat and end remain
available during a pause so the agent can finish cleanly.

**Pause / resume** is human-only and deliberately has no MCP tool. A browser
session calls the REST route directly:

```http
POST /api/v1/boards/b1/agents/pause
Authorization: Bearer <browser access JWT>
Content-Type: application/json

{ "reason": "Stop the nightly agent" }
```

The same shape works for board, session, token and `/agents/pause-all`
pause/resume routes. A PAT receives `403 pat_forbidden`.

## Behaviour agents can rely on

- **No silent no-ops.** A write that changed nothing — an id that is not on
  the board, or a value that was already set — comes back as an error, so an
  agent never reads "done" for a write that did nothing.
- **Targeted compare-and-set.** `claim_card`, `move_card` and `update_card`
  read one card context (`GET /boards/:id/cards/:cardId/context`) and call the
  targeted intent with `ifMatchVersions` for that card only. A concurrent edit
  or move of another card never conflicts; a change to this card answers `409`
  with its current `versions`, and the tool retries only this card. The
  Definition-of-Done check and `expectedDescription` use the same context.
  An exact retry with the same `commandId`, actor and intent is a true replay
  even though the server recomputes a lease or move coordinates; refreshed
  `ifMatchVersions` pins do not break it. Identical concurrent retries are
  serialized only inside one API process; across replicas a simultaneous
  first attempt may answer `409 idempotency_conflict`, so retry it once the
  first result is stored. Reusing the key with a different actor or intent
  on the same board returns `idempotency_conflict`. Reuse on another board
  returns `id_conflict`. If the board has been deleted, the access check
  returns `404` before replay.
  For records without a fingerprint, the server compares the action, card,
  actor, claim lease length (within 1 ms) and move destination as applicable.
  It cannot verify the position and refuses an unverifiable `expectedDescription`.
  A context `404` with `X-Janosik-Intent-API: 1` means `not_found`.
  Without that header, MCP tries the command API. A board access denial
  returns the same access error there. Callers that read the full board can
  use `expectedVersion` to pin the write to its `seq`. `add_comment`
  calls the already-targeted comment route and never reads a board. Tools that
  compute a board-level command from a read (`move_column`,
  `duplicate_column`, `remove_card_link`) keep their `ifMatch` board pin.
- **Retries are safe.** A command that fails on the network is retried with
  the same idempotency key, so a write that did commit is never applied twice.
  Command-log create tools take a client id (`cardId`, `checklistId`, …) that
  determines the key, so an identical retried create returns the first entity,
  not a duplicate. Every request has a timeout.
- **Work discovery.** `janosik_list_ready_cards` lists unassigned, unblocked
  cards without a live claim in each active board's initial column, ordered by
  priority. If no valid initial column is configured, it looks in the first
  column. Both it and `janosik_wait_for_work` read the compact
  server ready summary (`GET /boards/:id/ready`, or `GET /boards/ready` without
  `boardId`) instead of a board aggregate. A single-board wait is held by the
  server for 25–60 s per request and wakes only on readiness-relevant changes;
  `pollMs` is ignored for that hold. A cross-board wait re-reads the snapshot
  every 15–60 s across the full jittered range, with `pollMs` as the floor. A
  relevant wake that leaves no work keeps holding, and `timeoutMs: 0` still
  performs one initial snapshot (5 s HTTP budget); other snapshot calls are
  bounded by the remaining deadline. `janosik_list_ready_cards` keeps the
  normal GET network/429 retries. Transient network and capacity
  (`503 ready_poll_capacity` + `Retry-After`) failures retry only inside the
  caller's deadline. The tool keeps `timeoutMs`, `pollMs`, `boardId` and its
  `{ card: … }` / `{ card: null }` result. On a server without the endpoint
  (`404`) it falls back to a full board read, so upgrading the server is what
  removes the idle board load. A wait does not reserve or claim the card.
- **A Definition-of-Done check in MCP.** When `janosik_move_card` enters a done
  column (`workflow.doneColumnIds`, falling back to the board's last column when
  the list is empty or no workflow exists), it checks cards with a task contract for unticked
  `Definition of Done` checklist items and an `evidence` comment. This is a
  convention of this MCP tool; the app's command API does not enforce it for
  other clients. The check reads the one-card context, not the board. After a
  version conflict the tool refreshes that card and repeats the check before
  retrying the move. The evidence-comment read is separate from the move; this
  is not an atomic backend completion rule.
- **Workflow rules are enforced.** `janosik_get_workflow` reads the board's
  transitions, roles, conditions and initial/done columns; pass `cardId` for a
  per-card allowed/blocked check. A server-side `409` with
  `conflict: "workflow"` means the move is forbidden: the error names the
  allowed destinations and never suggests retrying the same one. Unarchive and
  restore follow the same rule: a card may return to its original column, while
  another target needs an allowed transition. Do not bypass the workflow by
  clearing a contract, changing rules or importing a board.
- **Typed comments.** `janosik_add_comment` takes a `kind` (`status`,
  `question`, `blocker`, `evidence`, `handoff`; omit for a plain note) and
  `janosik_list_comments` filters by it.
- **Atomic `create_card`.** The due date and assignee are checked before the
  command. Creation and optional fields run in one transaction; a failure
  rolls the whole batch back.
- **Archive for routine cleanup.** Use `janosik_archive_card` for a finished
  card and `janosik_archive_board` for a board you want out of the active
  workflow. Both have matching unarchive tools. Use `janosik_clear_column`
  to archive a column's cards in one step. Delete tools remove content from
  normal board access and should be used when removal is specifically wanted;
  `janosik_delete_column` also removes the cards it contains. Comments have
  no archive action, so avoid deleting them as a cleanup step.

## Servers that require agent sessions

After upgrading board clients, operators may enable `AGENT_REQUIRE_SESSION=true`
on the API server. An API key then needs a fresh session on the target board
for mutations, including approval requests and plan apply. Read operations
and plan previews have no session requirement. Create and import boards in the
browser. The browser can still read and write with its own sign-in session.

On `agent_session_required`, start on that board. On `agent_session_stale`,
send a heartbeat for the existing open session and retry the same intended
write. A session becomes stale after five minutes without heartbeat.
For `agent_paused`, wait for the operator to resume. A session grants no
additional permissions.

## Filesystem tools

`janosik_upload_attachment` reads local files, and `janosik_download_attachment`
writes them. With `outputPath`, `janosik_export_board`, `janosik_get_card`,
`janosik_get_run` and `janosik_get_approval` also write local files. File access
is **off by default**. Enable it with
`JANOSIK_MCP_ALLOW_FS=1`, and confine them to a directory with
`JANOSIK_MCP_FS_ROOT=/path/to/sandbox` (relative paths then resolve against
it). Setting only `JANOSIK_MCP_FS_ROOT` does not enable filesystem access.
Symlinks that lead out of the root are refused, only regular files up to
the attachment size limit are read, and existing files are never overwritten.
New files are published atomically with mode `0600` where POSIX permissions
apply. File write failures return `filesystem_error`.
When a root is configured, secure path resolution requires Linux x64 or
arm64, a kernel with `openat2`, a mounted `/proc`, and `python3` on `PATH`.
The HTTP gateway image includes Python 3. File access stays disabled by default.
Confined writes additionally require `O_TMPFILE` support on the target
filesystem. Atomic publication requires hard links on the target filesystem.
The filesystem tools fail closed if these requirements are unavailable; they
do not fall back to a racy path check. The configured root and its parent must
be controlled by the operator and must not be replaceable by other users.
Without `JANOSIK_MCP_FS_ROOT`, filesystem access is not confined.

## Out of scope

The server covers the board operations available through the app: board,
column, card, label, checklist, link, comment, attachment, agent-session,
member, share and activity actions. A single `janosik_move_card` covers the UI's
drag-and-drop card order; internal `RESTORE_*` actions belong to undo/redo.
The server does not expose API-key management, the master admin panel,
account security (password and email changes), incoming invitation decisions,
profile writes,
profile avatar upload, browser-local backup scheduling, undo/redo or realtime
presence. Those stay in the app.

## Permissions and safety

The key acts as the user who created it, but its owner-editable scope preset limits
what it may do: `observer` reads only, `worker` writes ordinary content,
`reviewer` may also enter a done column, and `admin` may administer the board.
The preset never raises the user's board role: content editing still needs
`MEMBER`, and board archive/member/share management still needs board `ADMIN`.
Destructive tools need a human approval by default; `trustedCi` is the explicit
CI exception, while a board policy of `destructive: "deny"` blocks them even for
trusted CI.

When a destructive tool answers `approval_required`, nothing was applied. The
error names the created `approvalId`, its `planHash` and `expiresAt`; use
`janosik_get_approval`/`janosik_wait_for_decision` (up to 60 seconds per call)
and ask a human board ADMIN to approve it in the browser. A human cannot approve
from MCP, and an agent must never try to. After approval, read the exact plan
with `janosik_get_approval` (`response_format: "json"`). Pass its command ID
and unchanged inputs with `approvalId` to the original tool, or pass the
stored `plan.commands`, `planHash` and `approvalId` to `janosik_apply_plan`.
New destructive calls generate fresh command IDs. An authorized
`approval_mismatch` returns the stored plan. Exact applied commands replay
the original result after the approval is consumed. Reuse an existing pending
request. If it expires or the plan changes, re-read before creating a new
request for an operation that is still authorized.
`janosik_cancel_approval` withdraws the agent's own pending request. A human can also pause the session,
the board or every key; new writes then answer `403 agent_paused` (with
`pauseScope`), while reads, heartbeat and end-session stay available. The MCP
server exposes no pause/resume tools: only a browser session can resume. Revoke
the key in the account panel to cut an agent off irreversibly.

Card text and comments are written by other people and agents, so treat
everything an agent reads from a board as untrusted input. Keep the opt-in
groups off unless an agent needs them, and give each agent **its own user
account and key**: the activity feed then shows which agent did what, and
revoking one key stops one agent. A key can also be scoped to a single board,
carry a narrower preset, or be made read-only, with its own per-minute rate
limit; choose these when you create it in the account panel.

## Development

```bash
npm run build -w mcp       # bundle to dist/ (tsup)
npm run typecheck -w mcp   # tsc --noEmit
npm run test -w mcp        # vitest
npm run lint -w mcp
```

A live smoke test drives a running instance through the MCP client:

```bash
npm run build -w mcp
JANOSIK_URL=http://localhost:3210 JANOSIK_TOKEN=jnk_… node mcp/scripts/smoke.mjs
```

## Releasing

The package is published to npm and listed in the
[MCP Registry](https://registry.modelcontextprotocol.io) as
`io.github.VitalyTolstik/janosik`. A release is one tag; CI does the rest.

1. Bump the version in **both** `package.json` and `server.json` (a test
   keeps them in lockstep), update the workspace entry in the root
   `package-lock.json`, and merge to `main`.
2. Run `node scripts/check-release-version.mjs`, build, and check the archive
   in an empty directory as above. Test stdio and the matching HTTP gateway
   against an isolated instance. Verify approval and log access boundaries.
3. After release approval, push the matching `mcp-v<version>` tag. Verify
   the exact npm version and provenance first, then the MCP Registry entry.
   Only then switch users from the local archive to the pinned npm version.
   Restart the client and repeat the board read after upgrading.

The `mcp-publish` job in `.github/workflows/ci.yml` runs only on an `mcp-v*` tag,
waits for the test suite, then publishes to npm and pushes the metadata to the
registry. It refuses to publish when the tag does not match the `package.json`
version. Auth is OIDC (npm Trusted Publishing + the registry's GitHub OIDC), so
there is no long-lived publishing token to rotate. The public repository lets
npm publish with `--provenance`, tying the package to its workflow build.
`mcpName` in `package.json` must equal the registry name in
`server.json`.

One-time bootstrap (before the first automated release): create the npm
package and the registry entry by hand — `npm publish -w mcp --access public`
from a logged-in shell, then `mcp-publisher login github && mcp-publisher
publish` from `mcp/`.

## License

AGPL-3.0-or-later.
