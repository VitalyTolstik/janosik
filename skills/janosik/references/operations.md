# Connection and board operations

Read only the sections relevant to the user's request. Tool schemas determine
exact parameters and limits; do not infer missing tools from this guide.

## First contact

Try the configured MCP connection first. If the client has no Janosik tools,
check its MCP server entry, whether the process started and whether the skill
folder is installed. Use [the install guide](../README.md) for this client.
A selected toolset or read-only server can omit an individual tool even when
the connection works. Ask the operator to enable only the needed group or write
access when it is within the user's scope.

On `401`, have the operator check the configured origin, whether the key is
still valid and whether the host was restarted after a configuration change.
Create a key only if the work needs one and no valid configured key can be
used. For `403`, report the actual role, key scope or session boundary. For
example, a board-bound key reaching a different board needs the intended board's
access, while a paused session needs an authorized resume. Neither is solved by
blindly restarting or broadening access.

| Operation | Preset | Why |
| --- | --- | --- |
| reading or reporting | `observer` | reads board data |
| content edits | `worker` | writes content without moving cards into Done |
| moving cards into Done | `reviewer` | may enter a done column |
| board/member administration | `admin` | only when the task needs it |

Scope the key to the board when the work is board-specific, keep it short-lived,
and put the value in `JANOSIK_TOKEN` in the MCP host environment. Enter the key only
in the MCP host configuration and keep it out of chat and board content.

## Connect and manage API keys

The operator creates a key in the app under **Account → API keys**, using a
browser user session. Copy it when shown: the full key is displayed once.
Choose the board scope, scope preset (`observer`, `worker`, `reviewer` or
`admin`), read-only setting, trusted-CI flag, expiry and rate limit for the
agent. The owner can edit the preset from a browser session, within the limits
of the user's board role. API-key
list/create/revoke endpoints reject API-key authentication; MCP has no tools
for minting or rotating credentials.

Configure the MCP host environment:

- `JANOSIK_URL`: clean HTTP(S) origin, such as `https://boards.example.com`.
  Do not include `/api`, `/app`, credentials, query or fragment.
- `JANOSIK_TOKEN`: the `jnk_...` key. Prefer environment configuration over a
  command-line token flag. Keep the real value out of cards, comments and reports.
- `JANOSIK_APP_BASE`: UI path used to build links, such as `/app` for the
  self-host image. It is separate from the API origin.

The MCP process reads configuration at startup and sends the key as Bearer
credentials on API requests. For rotation, create a replacement in the app,
update the host environment, restart MCP, verify access, then revoke the old key.
Never request a token in a board comment or copy it into task content.

`JANOSIK_MCP_TOOLSETS` selects groups; `default,members` extends the default,
`all` enables every group. The removed `invitations` name is accepted as a
no-op with a warning. `JANOSIK_MCP_READONLY=1` exposes only read tools.
Enabled tools do not expand the user's requested scope or the key's preset.

When an API-key operation emits activity, it is attributed as `actorType: "agent"`.
Reads do not create activity entries. Claims identify the session, then the
key, then the legacy user. An assignee is still a user. A board-scoped key
cannot create or import other boards.

## Approval-gated writes

A `409 approval_required` already contains the created `approvalId`,
`planHash` and `expiresAt`. Reuse it with `janosik_get_approval` and
`janosik_wait_for_decision` (up to 60 seconds per call). If you lost its ID,
list approvals and match the original session, exact action and plan hash.
Use `janosik_request_approval` for an explicitly prepared plan that has no
pending request. Do not retry the original unapproved write to check status.

Have a signed-in board ADMIN decide in the app. A designated task reviewer
accepts the work or requests fixes. A separate board ADMIN decision can
authorize a gated command. The actor applying it still needs the applicable
key preset, board role and allowed workflow edge. Done moves can require the
Reviewer preset even if an ADMIN has approved the plan.

While waiting, heartbeat with `waiting_approval` and follow the user's timing.
Finish other work only when it will leave the pinned versions intact. When
approved, use the same command inputs, including the original command ID if
supported, and add `approvalId`. For a prepared plan, use its exact commands
and hash with `janosik_apply_plan`. A raw REST equivalent sends
`X-Approval-Id` as a header. Verify the result. If the plan changed or the
request was rejected or expired, re-read and request a new decision only when
the revised or renewed operation is still authorized. Withdraw your own
pending request with `janosik_cancel_approval` if it is no longer needed.

The board policy and key still apply. `trustedCi` is an explicit exception to
the default gate, and `destructive: "deny"` also blocks a trusted CI key.

## Human handoffs

Send one short message naming who needs to act, the board/card/request, the
actual link, which control to click and what you will verify next. Use the
configured app origin and base path (such as `/app`) for these paths. Keep the
ID or key and title in the message so the user can find the object if needed.

| Who needs to act | Where and what to click | What you verify |
| --- | --- | --- |
| Board ADMIN approving a plan | `/board/<board-id>?agents=inbox&approval=<approval-id>` → **Inbox / Запросы** → **Approve / Одобрить** → **Approve plan / Одобрить план** | That request is approved and the original plan can be applied |
| Board ADMIN resuming a board or session | `/board/<board-id>?agents=live` → **Live / Активность** → **Resume agents / Возобновить агентов** for the board or **Resume / Возобновить** on the named session | The pause scope clears and the current session can continue |
| Key owner resuming a key | `/board/<board-id>?account=tokens` → **API keys / API-ключи** → **Resume / Возобновить** for that key, or **Resume all / Возобновить всех** for the account-wide pause | The reported pause scope clears |
| Key owner setting up a replacement | `/board/<board-id>?account=tokens&accountView=token-create` → **Create key / Создать ключ**. Set it in the MCP host and restart the connection | MCP can read the board and the intended write is in scope |
| Invitee accepting or declining | `/inbox?tab=invitations` → **Access / Доступ** → **Accept / Принять** or **Decline / Отклонить** on the named board | On acceptance, `janosik_list_members` shows the accepted member when available |

For example: “Администратор доски, откройте [запрос на перенос JC-42] и
нажмите **Одобрить → Одобрить план**. После этого я перенесу карточку и
проверю колонку.” Use the real deep link in the message. Keep the interaction
in the relevant product surface. A chat reply is unnecessary when MCP can
observe the outcome.

For a human reviewer, use a `kind: "handoff"` comment with the exact revision,
checks and review focus. When the user authorizes notifying an identified
active board member, verify their member ID and use
`[@Name](https://janosik.invalid/mention/<userId>)` in the comment. Copy the
canonical card link into the handoff and reuse the same idempotency key and
content if its write needs replay. An Inbox mention follows Janosik's
notification rules. Email depends on the recipient's settings.
If you cannot verify the recipient or send through the agreed channel, report
where the note is available without claiming delivery.

## Recover after a lost write response

A write can succeed before MCP loses its response. Save the original arguments,
key and any returned resource ID. On reconnect (including a new chat or agent
session), establish the board context again and read the actual result.

- For a card, read the card and the relevant comments, activity or approvals.
  Compare the title, checklist items, evidence and column with the intended
  sequence. Continue from the first missing step after confirming its
  prerequisites, permissions and current version.
- Read the current epic and its current children before repeating a change
  in epic status. If the intended status is already present, report it.
- Reuse the same arguments and original `idempotencyKey`, `commandId` or
  plan and approval where the tool supports replay. A REST key in the error
  is the original key, even if MCP generated it. Keep the same board and
  authorized actor; approvals that require the original session still do.
- Without a usable key, reconcile through the tools that read the affected
  resource. If the existing write is still uncertain, continue independent
  work and report what must be verified before sending another write.

For long comments or activity, keep the same card or board and the same
filter throughout the read. Follow the returned `next_cursor`, even when the
page holds fewer items than requested. If `omitted_item_id` is present, repeat
that page with its original input cursor, `limit: 1` and `outputPath` when local
file output is available. The returned `next_cursor` continues after that
item. If you cannot open the full item, mention that limit in your findings.

For edit history, call `janosik_list_comment_revisions` with the comment ID
and known card ID. Follow `next_cursor`; respect the server's
`historyIncomplete` flag when reporting what happened. When a board user asks
which agent is working, use `janosik_list_agent_sessions` and then
`janosik_get_agent_session` if needed. Read status, stale heartbeat and pause
separately. Observation leaves the session and its claim unchanged.

## Resolve an existing card

Use a supplied Janosik card link as the `query` to `janosik_search_cards`.
This works with `?cardKey=` or `?card=`, including an app installed under
`/app`. The board in the link fixes the scope. Verify that the link refers to
the instance this MCP connection represents. For a short key or ID, search
within the project board when it is known and check exact matches before
using a title match. Use `include_archived: true` to look for an archived card
by key or title. If there are multiple credible matches, show the card keys
and their direct links. Resolve access errors before deciding a card is
missing or creating another one.

## Recover a deleted board item

Use `janosik_list_deleted_board_items` to confirm the exact item, its type
and `purgeAt`. An archived card is handled with the archive tools. When a
card or column in Recently deleted needs restoration, give an authorized
board member its title and board link and point them to **Board menu →
Data & backups → Recently deleted → Restore**. In Russian, use **Меню
доски → Данные и бэкапы → Недавно удалённое → Восстановить**. If the
dialog asks for a destination column, name the intended column. After the
item is restored, verify it through the focused card/board read. If
`truncated` is true, the returned rows do not establish that an item is
absent from the remaining retention window.

## Structure, cards and labels

- Create/rename boards with their focused tools. Archive old boards for cleanup.
  Create/import are separate REST operations; inspect state before repeating
  them after an ambiguous failure. To create from an example, use the requested
  shipped template in `janosik_create_board` and pass the project language and
  local calendar when known. See [the template reference](templates.md).
- Create, rename, move, duplicate or sort columns as requested. Column order
  affects discovery and the MCP Done check when the board has no configured workflow.
  `janosik_set_column_wip_limit` changes a column setting; do not infer from the
  limit that a task is complete or that a move was rejected. Read the result.
- `janosik_move_card` covers moving between columns and ordering within a column.
  Use actual destination ids and its position parameter. Read the card and task
  contract and named transition conditions before moving it into a done column.
- Duplicate only when a separate card or column is wanted. Duplication is not a
  substitute for moving or unarchiving, and repeated duplicate calls create copies.
- Group a multi-card outcome in an epic with `janosik_create_epic`: 3+ independent
  subtasks, a roadmap, or several reviewable cards. A single change stays one
  card. Pass the epic id as `epicId` to card create or update, or null on update
  to clear membership.
  Read progress with `janosik_get_board` using `detail: "summary"`. Pass
  `epicId` to see its subtasks and their columns. Complete or reopen with
  `janosik_update_epic`. Deletion requires an admin token, follows the
  board's destructive policy, and keeps the cards in their columns.
- Manage existing labels with create/rename/color tools; use
  `janosik_set_card_label` for card membership. Deleting a board label affects
  cards using it. Do not treat label deletion as removing it from one card.
- Use focused card tools for priority, assignee, due date and cover, and checklist
  tools for steps. Read each schema for clearing values and supported palettes.

## Import and export

`janosik_export_board` returns the app's JSON export envelope; `outputPath`
requires filesystem access and is refused in MCP read-only mode. Export without
that option can return data in read-only mode. For responses over the size
budget, use a narrower board read or a file export when enabled; do not pretend
a truncated response is a complete backup.

`janosik_import_board` uses the app's import format to create a board. It is not
an update/merge operation for an existing board. Check its result and the created
board before claiming that every type of history was transferred.

## Attachments and local files

Listing attachments is separate from reading their bytes. Upload/download and
file export access the filesystem of the **MCP server machine**, which may differ
from the user's desktop or coding workspace.

File access is disabled by default. The operator enables
`JANOSIK_MCP_ALLOW_FS=1` and can confine access with
`JANOSIK_MCP_FS_ROOT=/path/to/sandbox`; setting the root alone does not enable it.
Relative paths resolve against the MCP process's working directory unless a
root is configured. A confined root requires Linux x64 or arm64, a kernel
with `openat2`, a mounted `/proc`, and `python3` on PATH. Confined writes
also need `O_TMPFILE` and hard-link support on the target filesystem. MCP
read-only mode disallows local writes. A container needs access to the intended
mounted directory. See [filesystem tools](https://github.com/VitalyTolstik/janosik/blob/main/mcp/README.md#filesystem-tools).
Symlink escapes and existing output files are refused. Choose a new destination instead of deleting
an existing file to get past this refusal. Respect attachment size/type limits;
if MIME inference fails, inspect the file and schema rather than inventing a type.

For screenshot/test evidence, upload an appropriate permitted file and post an
`evidence` comment explaining what it demonstrates. Do not claim an attachment
alone satisfies the typed evidence-comment check. Delete attachments only when
removal is intended; no attachment archive tool exists.

## Members, agent sessions and public shares

These are opt-in groups, except agent sessions (default). Use them when the
user asks for the corresponding operation, rather than as automatic
task-setup steps.

- `members`: list members, invite, change roles or remove access. Read current
  membership and intended role before changing it; backend admin rules apply.
  An authorized ADMIN can send an invitation with `janosik_invite_member`.
  Inviting, updating or removing a member is destructive and needs approval
  unless the key is trusted CI; a board `destructive: "deny"` policy blocks it.
- `sessions`: start a board-scoped agent session, heartbeat it and end it. A
  session adds attribution and pause context within the token's rights. Start
  before a write. Start/heartbeat are PAT-only. On servers with required
  sessions, a missing session returns `agent_session_required` and an expired
  heartbeat returns `agent_session_stale`. See
  [the session lifecycle](../SKILL.md#start-a-session-before-writing).
- `account`: `janosik_whoami` identifies the token owner and its scope. Profile
  writes, personal invite decisions, avatar upload, password, email and API
  keys require a browser session.
- `shares`: an ADMIN can list/create/update/refresh/revoke **public read-only**
  links. A `live` link follows the board; a `snapshot` is frozen and can survive
  deletion of its source board. Refresh recaptures a snapshot; it is not valid
  for live links. Check comment/attachment visibility and expiry against the
  sharing request. Return the URL supplied by MCP; do not guess its UI prefix.
  Creating, updating or revoking a share is destructive: it needs approval
  unless the key is trusted CI and the board policy allows it.
  Revoking public access requires revoking the share, not simply archiving the
  source board.

MCP does not expose browser-local backup scheduling, undo/redo, realtime
presence, incoming invitation decisions, profile writes, avatar upload, account security,
API-key management or the master admin panel. Explain these app-only boundaries
when a request reaches them.

## Find a failed operation by support code

If the user supplies a support code or an MCP result includes
`_meta["janosik/requestId"]`, use `janosik_find_own_logs` when available. It
looks up only events from the current MCP connection and returns up to 50.
Keep the same connection and work session while diagnosing. Look up the code
before ending the session or adopting a different one. If another board is
selected, pass the boardId of the active session that made the original call.
A new MCP connection
cannot read the previous connection's events, even when both use the same key. In stdio,
`janosik/requestId` points to the API response. If the call never reached
the API, use `janosik/localRequestId` to find the event in the MCP client's
local stderr logs.

For `journal_access_denied`, tell the key owner exactly where to click:
**Account → API keys → Edit → Read own diagnostic logs → Save**. Explain that
this lets the agent look up the event from its own connection by support
code. Retry the same code after they enable it. If the event belongs to a
browser, a different connection, or the toolset is unavailable, give the
instance administrator the support code and ask them to use
**Admin → Settings → Observability → Logs**. Do not ask for a broader key.
