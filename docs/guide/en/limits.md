# Self-hosted limits

A standard Janosik installation has **no per-account plan quotas**.
You can create a third board. Each column still holds at most **1,000 active
cards** and each attachment can be up to **25 MB**. This guide lists
defaults for a fresh Docker Compose installation. The instance owner can
change some of these values.

## Where to change limits

| Task | Where to go |
| --- | --- |
| Check traffic, 429 responses and the active request limit | [Master panel → Settings → Traffic & limits](admin/settings.md#traffic-and-rate-limit). The badge next to the field shows the source of the value. |
| Set a common request limit for each user | [Settings → Operations → Rate limit](admin/settings.md#rate-limit). This tab also controls retention and video processing. |
| Limit work in progress | [Column menu → WIP limit](user-guide/boards.md#wip-limits). The setting applies to that column alone. |
| Control which moves are allowed | [Board settings → Workflow](user-guide/workflow.md). Set the roles and conditions for each transition. |
| Limit an agent run and require approval | [Board settings → Agents & automation](user-guide/agents.md). Open **Agents** to review requests. |
| Limit an individual key | [Account → API keys](user-guide/account.md). Choose a board, permissions, expiration and request rate. |
| Adjust board counts, upload rates or agent limits | [Environment variables](self-hosting.md#environment-reference) for the `app` service. |

The instance owner can edit settings in the master panel. Operators can
view them. Board admins control their board settings. Limits without a menu
or variable listed below are fixed in this version.

## Boards and cards

`MAX_BOARDS_PER_USER=0` leaves board count unrestricted. A positive value
enables checks when creating or importing boards. The server counts boards
where the user has accepted membership and still has access, including
archived boards and boards owned by others. Deleted boards, pending
invitations and expired memberships do not count.

With a limit of `2`, a board you created and one you joined use both slots.
Archiving a board does not free a slot. The server rejects the entire import
if it would exceed the limit. Lowering the limit keeps existing boards intact.

| Resource | Limit |
| --- | --- |
| Columns, epics and labels per board | 12 columns, 200 epics, 50 labels |
| Active cards per column | 1,000. Archived cards are excluded |
| Column WIP limit | Unset by default. Choose 1 to 99 |
| Workflow transition rules | 200 per board |
| Labels and outgoing links per card | 20 labels and 50 links |
| Checklists | 20 per card, up to 100 items each |
| Acceptance criteria and definition of done | Up to 50 entries per list, 500 characters each |
| Members, invitations and comments | No plan quota on seats, daily invitations or comments per card |

If you lower the WIP limit to 5 in a column with 8 cards, all 8 stay in
place. You can add another card once 4 remain. Removing the WIP limit
leaves the 1,000-card ceiling in place.

## Text and files

| Field | Maximum characters |
| --- | --- |
| Board, column or checklist title | 100 |
| Card title and description | 300 and 64,000 |
| Epic title and description | 200 and 10,000 |
| Comment | 10,000. Janosik retains the last 50 revisions of each comment |
| Checklist item | 500 |
| Label or API key name | 50 |
| Board search query | 200 |

| Data | Limit |
| --- | --- |
| Attachments | 20 per card, 25 MB per file. Video is allowed. No plan quota on the total number of files per account |
| Attachment uploads | `UPLOAD_RATE_LIMIT=60` attempts per minute per user. Set `0` to disable this check |
| Avatar | 2 MB |
| JSON import or single-board export | 25 MB |
| Account data export archive | 50 MB |
| Standard JSON request | 256 KB. Imports, commands and plans have separate limits |

File sizes use binary units. For example, 25 MB means 26,214,400 bytes.
A reverse proxy may enforce a smaller limit. Turning off video transcoding
stops processing and still allows uploads. Allow room on the server for
files, the database and backups.

## Requests and sign-in

- **Traffic & limits** defaults to `THROTTLE_LIMIT=300` requests per minute.
  The editor accepts 1 to 1,000,000. Counters depend on the route and
  caller. Janosik tracks a signed-in user, a recognized API key or the IP
  address for other requests. Tabs signed into the same account share
  a counter for a given route.
- **Operations** has an additional per-user limit, off by default. Enter
  1 to 100,000 requests per minute. Each user has a separate counter
  in each API process. This check excludes `/api/v1/admin`, `/api/v1/auth`
  and `/api/v1/health`. Clearing the field disables only this check.
- **Sign-in and registration** each allow 5 attempts per minute. Password
  reset requests, email change requests and verification email resends
  each allow 3 attempts per hour.

The API process that saved the limit applies it on the next request.
Redis delivers the change to other replicas without a restart. If a replica
missed the update, for example during a Redis outage, restart that replica
to load the saved value from the database.
The saved value takes precedence over `THROTTLE_LIMIT`.

After changing a Compose variable, recreate the affected service. For
example, after editing `MAX_BOARDS_PER_USER` in a standard installation,
run `docker compose up -d --no-deps app` from the installation directory.

## Agents and API keys

Each API process tracks session, key and board budgets separately.
A batch write (`POST …/commands/batch`) or plan application
(`POST …/plans/apply`) with 10 valid commands costs 10 units. Other requests,
including a plan preview, cost one unit each. The standard request limit
also applies. The following defaults assume `THROTTLE_LIMIT=300`.

| Scope | Default |
| --- | --- |
| Agent session | 600 units per minute, `AGENT_SESSION_RATE_LIMIT` |
| API key | 600 units per minute, `AGENT_TOKEN_RATE_LIMIT`. An individual key can specify 1 to 100,000. The lower limit applies |
| All agents on one board | 12,000 units per minute, `BOARD_RATE_LIMIT` |
| Command wait when a board is busy | `AGENT_COMMAND_QUEUE_MS=1500` ms. The range is 0 to 30,000. Zero disables waiting |
| Command batch | 100 commands. Up to 2 MB per command and 10 MB per command or plan request |
| Plan run | Up to 100 commands and 50 cards. A board admin can lower either limit to 1 |
| Approval lifetime | 60 minutes, adjustable from 5 to 1,440 minutes |
| Card claim via MCP | 15 minutes, adjustable from 1 minute to 24 hours |
| API key lifetime | The web form defaults to no expiration. In the API, omitting `expiresAt` sets a 90-day lifetime. Pass `null` for no expiration or specify a date up to 3,650 days ahead |

For the three per-minute agent variables, `0` selects automatic sizing.
With a global limit of `N`, a session gets `max(600, N)`, a key gets
`max(600, ceil(N / 4))` and a board gets `max(12000, 2 × N)`.
Each variable also accepts a fixed value from 100 to 1,000,000 units.

There is no plan quota on the number of keys, keys issued per day,
concurrent runs, claims or agent sessions. After 5 minutes without a
heartbeat an agent session is marked stale. The optional [MCP HTTP
gateway](mcp.md) has its own connection limits of 500 sessions per
gateway and up to 50 per key by default (`JANOSIK_MCP_HTTP_MAX_SESSIONS`
and `JANOSIK_MCP_HTTP_MAX_SESSIONS_PER_TOKEN`). These settings do not
apply to stdio.

## Public links and live updates

| Resource | Default |
| --- | --- |
| Active links per board | 5 live links and 10 snapshots |
| Attachments in one snapshot | Up to 500 files and 100 MB total |
| Comments in one snapshot | Up to 1,000 comments and 10 MB total |
| Public requests | `SHARE_RATE_LIMIT=240` per minute per link. The preview image uses `SHARE_OG_RATE_LIMIT=60` |
| Live update streams (SSE) | `SSE_MAX_CONNECTIONS=5000` per API instance, `SSE_MAX_PER_USER=32` per user and `SSE_MAX_PER_BOARD=0` for no separate board cap |

## Troubleshoot a rejected action

| Response | What to check |
| --- | --- |
| `409 limit_exceeded` on creation or import | Compare accessible boards with `MAX_BOARDS_PER_USER`. Include archived boards and boards you joined |
| `413` | Check file, JSON or batch size against the operation limit and your reverse proxy configuration |
| `429` | Check the route, user, key and session. If the response includes `Retry-After`, wait the indicated number of seconds |
| `503 rate_limited` | The board command queue is busy. Reduce concurrency and wait before retrying |

If a card cannot move despite an open slot, check the role, transition
conditions and approval policy. To investigate a request, open the
[master panel journal](admin/monitoring.md#find-a-request).
