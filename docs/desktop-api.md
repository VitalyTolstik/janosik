# Desktop API coverage

The desktop target keeps **94** of the **243** Web method/path pairs. The local router mounts **86** operations. The renderer permits **70** of the 86. **8** target operations are missing. All **149** excluded pairs are absent from the local router and blocked by the renderer.

The Web contract column shows the operation ID, authentication alternatives and response status codes from [OpenAPI](../contracts/openapi.yaml). It covers 118 pairs across both tables. `Nest` means the path exists only in a [Web controller](../backend/src). The tables omit the common `/api/v1` prefix. Parameter names are interchangeable for matching. Methods and literal segments must agree.

**REST** is the intended shared contract. **LOCAL** adapts identity, configuration and probes to a single profile. **SSE** streams events. **DESKTOP** marks local operations with no Web counterpart. The Axum column identifies the registration module under [src-tauri/src/api](../src-tauri/src/api). **Renderer** answers whether [clientFetch](../ui/src/desktop/transport.ts) accepts a representative request. A yes does not establish a visible control, permission for a principal, or support for every query option. The tests below cover those separately.

## Check the inventory

Run these commands from the repository root with the pinned Node version and installed workspace dependencies.

```sh
node scripts/desktop/api-matrix.mjs
npm run openapi:check
npm run openapi:test
npm run desktop:test
```

[The inventory check](../scripts/desktop/api-matrix.mjs) compares the reviewed scope below with the Nest controller decorators (including array aliases), OpenAPI operations and the mounted Axum routers. It bundles the renderer transport in memory with a fake bearer and a stubbed fetch, then tries each pair. The check fails for unclassified operations, changes in the generated columns, enabled OFF routes or UI calls without a route. After reviewing an intentional change, use `node scripts/desktop/api-matrix.mjs --write` to refresh derived columns. Reconcile the scope, totals, deviations and tests in the same change.

This is a route inventory. It cannot prove runtime authorization, shape equivalence, or the absence of calls through a different network API. A valid authenticated request to an unknown path normally returns 404. Authentication and origin checks can reject the request first. A method mismatch on a registered path can produce 405.

## Desktop behavior and open gaps

- The listener binds IPv4 loopback on the first available port from 3847 through 3849. The UI uses a process-local owner bearer from the native bootstrap and the exact application origin. The [access layer](../src-tauri/src/api/access.rs) validates the destination even on the three public GET endpoints. Browser session cookies, registration and remote login are absent. A PAT is an independent credential scoped to this profile.
- [PolicyGate](../src-tauri/src/policy.rs) checks board grants for domain operations. Observer or read-only keys can inspect permitted boards. Worker is required for ordinary edits and reviewer for entering Done. Board policy may add a hard denial or require approval. Approvals never grant a missing scope. Token management, settings under `/agent-policy`, approval decisions, the global agent overview, the personal inbox and applying a run revert require the owner. PATs may preview or request a dry run without the private diff. An agent session belongs to its original token and board.
- `/auth/config` disables registration and public shares. `/auth/me` projects the local identity, with token metadata for a PAT. Health returns status only. Readiness checks the local profile, may reuse a probe for two seconds, and reports Redis disabled.
- For workspace reads, `X-Agent-Session` limits even a multi-board key to its session board. The [workspace tests](../src-tauri/src/api/overview/tests.rs) check this on the board list, search and ready snapshots. A stale or unrelated session cannot read the projection.
- **Attachment approval differs from Web.** Deleting another principal's attachment can automatically create a [pending approval](../src-tauri/src/db/writer/approvals.rs). On `approval_required`, the agent can retry the same DELETE with `X-Approval-Id` after the owner approves. The grant is bound to the target and the `unused` option. Explicit `POST /boards/{boardId}/approvals` accepts command plans only. A caller cannot submit an attachment operation list directly.
- [Transfer](../src-tauri/src/api/transfer.rs) supports **owner-only** single-board export and import. The Web contract also lists PATs. For JSON, `POST /boards/import?dryRun=1` or `?dryRun=true` returns HTTP 200 with the board, card, column, label and epic counts and `withinLimit`. The preview leaves the database, files and idempotency records untouched. Omit `dryRun` or set it to `0` or `false` to import and receive HTTP 201. Unsupported import query parameters and values return HTTP 400. Previewing a local attachment archive also returns HTTP 400. Transfer can return 507 for insufficient staging space. Do not send a local file path as an API argument. Thumbnail generation is limited to supported images. The Web poster endpoint is OFF.
- Board snapshots return sequence and revision information. A comment or file change can advance the aggregate revision without a command. The UI reads summary and card pages and reconnects via SSE and a fresh snapshot. Command sequence numbers need not be contiguous across boards. The server may request a resync for lag or when a delta exceeds 5,000 commands or 16 MiB. The renderer sends `presence=0` on board streams. Board SSE accepts scoped credentials. Personal events require the owner.
- Board search includes descriptions, live checklist items, comments and visible filenames, with a complete ID list and at most 200 explanations. Workspace reference search returns identities only. Card faces and ready-work snapshots serve API and MCP clients without a WebView call. A single-board ready poll accepts waits up to 60 seconds. Held polls and SSE use the same local hub with 32 slots per profile and at most 16 per board. Authorized readers can share a post-wake projection for the same board, sequence and revision for one second. A timeout returns 204 with the current sequence. The global ready endpoint returns a snapshot only.
- [Streamable HTTP MCP](../src-tauri/src/api/mcp/transport.rs) uses `/mcp` outside the REST inventory. It requires a PAT and uses the same profile and board permissions. See the [tool catalog](../src-tauri/src/api/mcp/catalog.json) and [SDK client check](../scripts/desktop/mcp-client.ts). Batch commands count individually against the token budget. The local renderer has no path to the MCP endpoint through its REST transport.
- Desktop seeds the first board and the owner can import or create another. [Board lifecycle](../src-tauri/src/api/board_lifecycle.rs) requires the owner for creation, soft deletion and trash access. The profile-wide trash lists deleted boards even when no live board remains. Restore a board by submitting the `revision` from that list. Restoration checks retention and uses the existing command writer or a retained record with its dependencies present. Label assignments use a scoped board read. Local undo uses the preimage captured by the writer.
- **Missing account operations (8).** Profile editing, avatar read and upload, four asynchronous account export operations and permanent deletion of revoked token records have no handlers. Board transfer does not produce an account export. Revocation and replacement are available. The Desktop UI omits the corresponding Web account controls.

## Review evidence

The following references identify test coverage and remaining manual checks. Release, installation and resource measurements require evidence from the exact artifacts and operating systems under review.

| Check | Evidence or required verification |
| --- | --- |
| 01 P0 Offline writes | [Card creation](../ui/src/desktop/create-card.test.tsx) and [HTTP restart](../src-tauri/src/api/restart_tests.rs). Exercise queued edits with the external network disconnected. |
| 02 P0 Restored authority | [Backup and rollback](../src-tauri/src/profile/backup/tests.rs) and [retired credentials](../src-tauri/src/api/token_tests/recovery.rs) check restore without reactivating keys or pending authority. |
| 03 P0 Agent permissions | [Access](../src-tauri/src/api/access_tests.rs), [approvals](../src-tauri/src/api/approvals/tests.rs), [sessions](../src-tauri/src/api/sessions/tests.rs) and [runs](../src-tauri/src/api/runs/tests.rs) cover denials, approval checks and owner-only application. Compare equivalent MCP requests through the SDK. |
| 04 P1 Keys and port | [Rotation](../src-tauri/src/api/token_tests/recovery.rs), [live streams](../src-tauri/src/api/token_tests/live.rs) and [client setup](../ui/src/desktop/keys/DesktopKeys.test.tsx) cover revocation and reconnection. |
| 05 P1 CORS | [Preflight and 304](../src-tauri/src/api/access_tests.rs) cover origin, ETag, board sequence, file count, request ID and resync headers. |
| 06 P1 SQLite constraints | [Migration checks](../scripts/desktop/check_migration.py) and [SQLite tests](../src-tauri/tests/sqlite.rs) cover rejected operations, rollback and integrity. |
| 07 P1 Quit | [Drain on shutdown](../src-tauri/tests/shutdown.rs) and [UI lifecycle](../ui/src/desktop/lifecycle.test.tsx). Verify the last pending edit after a real tray quit and restart. |
| 08 P1 SSE | [Hub limits](../src-tauri/src/events/tests.rs), [HTTP replay](../src-tauri/src/api/reads/events/tests.rs) and [reconnect](../ui/src/desktop/DesktopRealtime.test.tsx) cover slow readers, recovery and subscription disposal. |
| 09 P1 History and archive | [History query plan](../src-tauri/tests/history.rs) and [performance client](../scripts/desktop/perf-client.ts). Record multi-board read and write costs separately. |
| 10 P1 WAL and startup | [Linked engine](../src-tauri/tests/sqlite.rs) and [conditional backup](../src-tauri/src/profile/backup/tests.rs). Check ordinary reopen and migration independently. |
| 11 P1 Offline install | [Windows](../scripts/desktop/check-windows-bundles.ps1) and [Unix package smoke](../scripts/desktop/check-packaged-runtime.sh). Verify every declared architecture on a clean offline system. |
| 12 P1 Release isolation | [Desktop workflow](../.github/workflows/release-desktop.yml) checks package names, hashes and Web latest release identity. A draft requires a separate release decision. |
| 13 P1 Capability boundaries | [Transport](../ui/src/desktop/transport.test.ts), [window IPC](../src-tauri/src/window/tests.rs), [catalog validation](../scripts/desktop/mcp-catalog.ts) and this inventory check guard membership, native paths and off-profile calls. |
| 14 P1 Retry and limits | [Batches](../src-tauri/src/api/batch_tests.rs), [replay](../src-tauri/src/db/writer/replay_tests.rs), [budgets](../src-tauri/src/api/token_tests/budget.rs) and [upload limits](../src-tauri/src/api/attachment_tests/limits.rs). |
| 15 P2 Background cost | [Lifecycle](../ui/src/desktop/lifecycle.test.tsx) and [personal events](../ui/src/desktop/personal-events.test.tsx). Measure memory and live subscription counts over ten hide/show cycles. |
| 16 P2 Packaging | Review [build steps](../.github/workflows/release-desktop.yml) and the installed file inventory for a single frontend build and absence of Node, Prisma Engine and FFmpeg. |
| 17 P1 CSP and ports | [Listener reservation](../src-tauri/src/api/tests.rs) and [window CSP](../src-tauri/src/window/tests.rs) verify loopback selection, exhaustion, retry and static connect sources. |
| 18 P1 Tray restore | [UI lifecycle](../ui/src/desktop/lifecycle.test.tsx) and [native shutdown](../src-tauri/src/shutdown/tests.rs). Verify the same window and unsaved draft, suspended readers and a single reconnect on each platform. |
| 19 P1 macOS signature | [DMG checks](../.github/workflows/release-desktop.yml) inspect the embedded app and ad-hoc signature. Public distribution still requires Developer ID signing and notarization. |

## Local target

| Method | Path | Profile | Web contract | Axum module | Renderer |
| --- | --- | --- | --- | --- | --- |
| GET | `/boards/{boardId}/activity` | REST | listBoardActivity · UI + PAT · 200, 400, 401, 403, 404, 429 | reads/mod.rs | yes |
| GET | `/cards/{cardId}/activity` | REST | listCardActivity · UI + PAT · 200, 400, 401, 403, 404, 429 | reads/mod.rs | yes |
| POST | `/agents/pause-all` | REST | pauseAllAgentTokens · UI · 200, 401, 403, 429 | tokens.rs | yes |
| POST | `/agents/resume-all` | REST | resumeAllAgentTokens · UI · 200, 401, 403, 409, 429 | tokens.rs | yes |
| POST | `/boards/{boardId}/agents/pause` | REST | pauseBoardAgents · UI · 200, 401, 403, 404, 429 | sessions.rs | yes |
| POST | `/boards/{boardId}/agents/resume` | REST | resumeBoardAgents · UI · 200, 401, 403, 404, 409, 429 | sessions.rs | yes |
| GET | `/boards/{boardId}/agent-sessions` | REST | listAgentSessions · UI + PAT · 200, 400, 401, 403, 404, 429 | sessions.rs | yes |
| POST | `/boards/{boardId}/agent-sessions` | REST | startAgentSession · PAT · 201, 400, 401, 403, 404, 409, 429 | sessions.rs | no |
| GET | `/boards/{boardId}/agent-sessions/{sessionId}` | REST | getAgentSession · UI + PAT · 200, 401, 403, 404, 429 | sessions.rs | yes |
| POST | `/boards/{boardId}/agent-sessions/{sessionId}/end` | REST | endAgentSession · UI + PAT · 200, 400, 401, 403, 404, 429 | sessions.rs | yes |
| POST | `/boards/{boardId}/agent-sessions/{sessionId}/heartbeat` | REST | heartbeatAgentSession · PAT · 200, 400, 401, 403, 404, 429 | sessions.rs | no |
| POST | `/boards/{boardId}/agent-sessions/{sessionId}/pause` | REST | pauseAgentSession · UI · 200, 401, 403, 404, 429 | sessions.rs | yes |
| POST | `/boards/{boardId}/agent-sessions/{sessionId}/resume` | REST | resumeAgentSession · UI · 200, 401, 403, 404, 409, 429 | sessions.rs | yes |
| GET | `/agents/overview` | REST | getAgentsOverview · UI · 200, 400, 401, 403, 404, 429 | overview.rs | no |
| GET | `/boards/{boardId}/approvals` | REST | listApprovals · UI + PAT · 200, 401, 403, 404, 429 | approvals.rs | yes |
| POST | `/boards/{boardId}/approvals` | REST | createApproval · PAT · 201, 400, 401, 403, 404, 409, 429 | approvals.rs | no |
| GET | `/boards/{boardId}/approvals/{approvalId}` | REST | getApproval · UI + PAT · 200, 401, 403, 404, 429 | approvals.rs | yes |
| POST | `/boards/{boardId}/approvals/{approvalId}/cancel` | REST | cancelApproval · UI + PAT · 200, 401, 403, 404, 409, 429 | approvals.rs | yes |
| POST | `/boards/{boardId}/approvals/{approvalId}/decision` | REST | decideApproval · UI · 200, 400, 401, 403, 404, 409, 429 | approvals.rs | yes |
| DELETE | `/attachments/{attachmentId}` | REST | deleteAttachment · UI + PAT · 200, 401, 403, 404, 409, 429 | attachments.rs | yes |
| GET | `/attachments/{attachmentId}/board-context` | REST | getAttachmentBoardContext · UI + PAT · 200, 401, 403, 404 | reads/attachments.rs | no |
| GET | `/attachments/{attachmentId}/content` | REST | downloadAttachment · UI + PAT · 200, 206, 401, 403, 404, 416, 429 | reads/attachments.rs | yes |
| GET | `/attachments/{attachmentId}/thumbnail` | REST | downloadAttachmentThumbnail · UI + PAT · 200, 401, 403, 404, 429 | reads/attachments.rs | yes |
| GET | `/cards/{cardId}/attachments` | REST | listAttachments · UI + PAT · 200, 401, 403, 404, 429 | reads/attachments.rs | yes |
| POST | `/cards/{cardId}/attachments` | REST | uploadAttachment · UI + PAT · 201, 400, 401, 403, 404, 409, 413, 429 | attachments.rs | yes |
| GET | `/auth/config` | LOCAL | getAuthConfig · public · 200, 429 | reads/mod.rs | yes |
| GET | `/auth/me` | LOCAL | getCurrentUser · UI + PAT · 200, 401, 429 | reads/mod.rs | yes |
| GET | `/boards` | REST | listBoards · UI + PAT · 200, 401, 429 | reads/mod.rs | yes |
| POST | `/boards` | REST | createBoard · UI + PAT · 201, 400, 401, 403, 409, 413, 429, 503 | board_lifecycle.rs | yes |
| GET | `/boards/deleted` | REST | listDeletedWorkspaceBoards · UI · 200, 401, 403 | board_lifecycle.rs | yes |
| POST | `/boards/deleted/{boardId}/restore` | REST | restoreDeletedWorkspaceBoard · UI · 200, 400, 401, 403, 404, 409, 410 | board_lifecycle.rs | yes |
| POST | `/boards/import` | REST | importBoards · UI + PAT · 200, 201, 400, 401, 403, 409, 413, 429 | transfer.rs | yes |
| GET | `/boards/ready` | REST | listReadyWork · UI + PAT · 200, 400, 401, 429 | overview.rs | no |
| GET | `/boards/search` | REST | searchWorkspaceMatches · UI + PAT · 200, 400, 401, 429 | overview.rs | yes |
| DELETE | `/boards/{boardId}` | REST | deleteBoard · UI + PAT · 200, 401, 403, 404, 409, 429 | board_lifecycle.rs | yes |
| GET | `/boards/{boardId}` | REST | getBoard · UI + PAT · 200, 304, 401, 403, 404, 429, 503 | overview.rs | yes |
| GET | `/boards/{boardId}/agent-policy` | REST | getAgentPolicy · UI · 200, 401, 403, 404, 429 | approvals.rs | yes |
| PATCH | `/boards/{boardId}/agent-policy` | REST | updateAgentPolicy · UI · 200, 400, 401, 403, 404, 409, 429 | approvals.rs | yes |
| GET | `/boards/{boardId}/deleted` | REST | listDeletedBoardItems · UI + PAT · 200, 401, 403, 404, 429 | board_lifecycle.rs | yes |
| POST | `/boards/{boardId}/deleted/{itemType}/{itemId}/restore` | REST | restoreDeletedBoardItem · UI + PAT · 200, 400, 401, 403, 404, 409, 410, 429 | board_lifecycle.rs | yes |
| GET | `/boards/{boardId}/epics/{epicId}` | REST | getBoardEpicDetail · UI + PAT · 200, 304, 401, 403, 404, 429, 503 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/export` | REST | exportBoard · UI + PAT · 200, 401, 403, 404, 413, 429 | transfer.rs | yes |
| GET | `/boards/{boardId}/labels/{labelId}/assignments` | REST | listLabelAssignments · UI + PAT · 200, 401, 403, 404, 429 | board_lifecycle.rs | no |
| GET | `/boards/{boardId}/ready` | REST | getBoardReady · UI + PAT · 200, 204, 400, 401, 403, 404, 429, 503 | overview.rs | no |
| GET | `/boards/{boardId}/search` | REST | searchBoardCards · UI + PAT · 200, 400, 401, 403, 404, 429 | overview.rs | yes |
| GET | `/boards/{boardId}/summary` | REST | getBoardReadSummary · UI + PAT · 200, 304, 400, 401, 403, 404, 429, 503 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/cards` | REST | listBoardCardPage · UI + PAT · 200, 304, 400, 401, 403, 404, 429, 503 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/cards/by-key/{issueKey}` | REST | resolveBoardCardIssueKey · UI + PAT · 200, 401, 403, 404, 429 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/cards/{cardId}` | REST | getBoardCardDetail · UI + PAT · 200, 304, 401, 403, 404, 429, 503 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/search/cards` | REST | searchBoardCardFaces · UI + PAT · 200, 400, 401, 403, 404, 429 | overview.rs | no |
| PATCH | `/boards/{boardId}/cards/{cardId}` | REST | patchCardIntent · UI + PAT · 200, 400, 401, 403, 404, 409, 429, 503 | reads/mod.rs | yes |
| POST | `/boards/{boardId}/cards/{cardId}/claim` | REST | claimCardIntent · UI + PAT · 200, 400, 401, 403, 404, 409, 429, 503 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/cards/{cardId}/context` | REST | getCardIntentContext · UI + PAT · 200, 401, 403, 404, 429 | reads/mod.rs | yes |
| POST | `/boards/{boardId}/cards/{cardId}/move` | REST | moveCardIntent · UI + PAT · 200, 400, 401, 403, 404, 409, 429, 503 | reads/mod.rs | yes |
| GET | `/boards/{boardId}/commands` | REST | listCommands · UI + PAT · 200, 401, 403, 404, 429 | reads/events.rs | no |
| POST | `/boards/{boardId}/commands` | REST | applyCommand · UI + PAT · 200, 400, 401, 403, 404, 408, 409, 413, 429, 503 | mod.rs | yes |
| POST | `/boards/{boardId}/commands/batch` | REST | applyCommandBatch · UI + PAT · 200, 400, 401, 403, 404, 408, 409, 413, 429, 503 | mod.rs | yes |
| GET | `/cards/{cardId}/board-context` | REST | getCardBoardContext · UI + PAT · 200, 401, 403, 404 | reads/comments.rs | no |
| GET | `/cards/{cardId}/comments` | REST | listComments · UI + PAT · 200, 400, 401, 403, 404, 429 | reads/comments.rs | yes |
| POST | `/cards/{cardId}/comments` | REST | createComment · UI + PAT · 201, 400, 401, 403, 404, 409, 429 | comments.rs | yes |
| GET | `/cards/{cardId}/comments/{commentId}/revisions` | REST | Nest | reads/comments.rs | yes |
| DELETE | `/comments/{commentId}` | REST | deleteComment · UI + PAT · 200, 401, 403, 404, 429 | comments.rs | yes |
| PATCH | `/comments/{commentId}` | REST | updateComment · UI + PAT · 200, 400, 401, 403, 404, 429 | comments.rs | yes |
| GET | `/comments/{commentId}/board-context` | REST | getCommentBoardContext · UI + PAT · 200, 401, 403, 404 | reads/comments.rs | no |
| GET | `/comments/{commentId}/revisions` | REST | listCommentRevisions · UI + PAT · 200, 400, 401, 403, 404, 429 | reads/comments.rs | yes |
| GET | `/boards/{id}/events` | SSE | Nest | reads/events.rs | yes |
| GET | `/health` | LOCAL | getLiveness · public · 200 | health.rs | no |
| GET | `/health/ready` | LOCAL | getReadiness · public · 200, 503 | health.rs | no |
| GET | `/users/me/notifications` | REST | listAttentionNotifications · UI · 200, 400, 401, 403, 429 | inbox.rs | yes |
| POST | `/users/me/notifications/read-all` | REST | markAllAttentionNotificationsRead · UI · 200, 400, 401, 403, 429 | inbox.rs | yes |
| POST | `/users/me/notifications/{id}/read` | REST | markAttentionNotificationRead · UI · 200, 401, 403, 404, 429 | inbox.rs | yes |
| POST | `/users/me/notifications/{id}/unread` | REST | markAttentionNotificationUnread · UI · 200, 401, 403, 404, 429 | inbox.rs | yes |
| POST | `/boards/{boardId}/plans` | REST | previewPlan · UI + PAT · 200, 400, 401, 403, 404, 409, 429 | approvals.rs | no |
| POST | `/boards/{boardId}/plans/apply` | REST | applyPlan · UI + PAT · 200, 400, 401, 403, 404, 409, 413, 429, 503 | approvals.rs | no |
| GET | `/boards/{boardId}/runs` | REST | listRuns · UI + PAT · 200, 400, 401, 403, 404, 429 | runs.rs | yes |
| GET | `/boards/{boardId}/runs/{runId}` | REST | getRun · UI + PAT · 200, 401, 403, 404, 429 | runs.rs | yes |
| POST | `/boards/{boardId}/runs/{runId}/revert` | REST | revertRun · UI + PAT · 200, 400, 401, 403, 404, 409, 429 | runs.rs | yes |
| POST | `/boards/{boardId}/runs/{runId}/revert/preview` | REST | previewRunRevert · UI + PAT · 200, 401, 403, 404, 409, 429 | runs.rs | yes |
| GET | `/users/me/events` | SSE | streamUserEvents · UI · 200, 401, 403, 503 | reads/events.rs | yes |
| PATCH | `/users/me` | REST | updateProfile · UI · 200, 400, 401, 403, 404, 409, 429 | missing | no |
| PATCH | `/users/me/avatar` | REST | uploadAvatar · UI · 200, 400, 401, 403, 413, 429 | missing | no |
| POST | `/users/me/export` | REST | requestAccountExport · UI · 202, 401, 403, 409, 429 | missing | no |
| GET | `/users/me/export/latest` | REST | getLatestAccountExport · UI · 200, 401, 403, 429 | missing | no |
| GET | `/users/me/export/{exportId}` | REST | getAccountExport · UI · 200, 401, 403, 404, 429 | missing | no |
| GET | `/users/me/export/{exportId}/download` | REST | downloadAccountExport · UI · 200, 401, 403, 404, 409, 410, 413, 429 | missing | no |
| GET | `/users/{userId}/avatar` | REST | getUserAvatar · UI + PAT · 200, 401, 404, 429 | missing | no |
| GET | `/users/me/tokens` | REST | listApiTokens · UI · 200, 401, 403, 429 | tokens.rs | yes |
| POST | `/users/me/tokens` | REST | createApiToken · UI · 201, 400, 401, 403, 409, 413, 429 | tokens.rs | yes |
| DELETE | `/users/me/tokens/{tokenId}` | REST | revokeApiToken · UI · 200, 401, 403, 404, 429 | tokens.rs | yes |
| PATCH | `/users/me/tokens/{tokenId}` | REST | updateApiToken · UI · 200, 400, 401, 403, 404, 409, 429 | tokens.rs | yes |
| POST | `/users/me/tokens/{tokenId}/pause` | REST | pauseApiToken · UI · 200, 401, 403, 404, 429 | tokens.rs | yes |
| DELETE | `/users/me/tokens/{tokenId}/permanent` | REST | deleteRevokedApiToken · UI · 200, 401, 403, 404, 409, 429 | missing | no |
| POST | `/users/me/tokens/{tokenId}/replace` | REST | replaceApiToken · UI · 201, 400, 401, 403, 404, 409, 413, 429, 503 | tokens.rs | yes |
| POST | `/users/me/tokens/{tokenId}/resume` | REST | resumeApiToken · UI · 200, 401, 403, 404, 409, 429 | tokens.rs | yes |

## Disabled web operations

These method/path pairs are excluded from both the Axum API and the renderer. [HTTP tests](../src-tauri/src/api/overview/tests.rs) instantiate both local principals against a temporary profile and require 404 on every OFF pair. The separate Web admin queue middleware is also absent. Implementing any of these locally requires a deliberate scope and authorization review.

| Method | Path | Profile | Web contract |
| --- | --- | --- | --- |
| GET | `/admin/admins` | OFF | Nest |
| POST | `/admin/admins` | OFF | Nest |
| DELETE | `/admin/admins/{id}` | OFF | Nest |
| PATCH | `/admin/admins/{id}` | OFF | Nest |
| POST | `/admin/admins/{id}/password/reset` | OFF | Nest |
| POST | `/admin/admins/{id}/sessions/revoke` | OFF | Nest |
| GET | `/admin/announcements` | OFF | Nest |
| POST | `/admin/announcements` | OFF | Nest |
| DELETE | `/admin/announcements/{id}` | OFF | Nest |
| PATCH | `/admin/announcements/{id}` | OFF | Nest |
| GET | `/admin/attachments/{attachmentId}/download` | OFF | Nest |
| DELETE | `/admin/attachments/{id}` | OFF | Nest |
| GET | `/admin/audit` | OFF | Nest |
| GET | `/admin/boards` | OFF | Nest |
| POST | `/admin/boards` | OFF | Nest |
| DELETE | `/admin/boards/{id}` | OFF | Nest |
| POST | `/admin/boards/{id}/archive` | OFF | Nest |
| POST | `/admin/boards/{id}/commands` | OFF | Nest |
| GET | `/admin/boards/{id}/content` | OFF | Nest |
| POST | `/admin/boards/{id}/members` | OFF | Nest |
| DELETE | `/admin/boards/{id}/members/{memberId}` | OFF | Nest |
| PATCH | `/admin/boards/{id}/members/{memberId}` | OFF | Nest |
| GET | `/admin/boards/{id}/meta` | OFF | Nest |
| POST | `/admin/boards/{id}/owner` | OFF | Nest |
| POST | `/admin/boards/{id}/unarchive` | OFF | Nest |
| GET | `/admin/cards` | OFF | Nest |
| DELETE | `/admin/cards/{id}` | OFF | Nest |
| POST | `/admin/cards/{id}/archive` | OFF | Nest |
| GET | `/admin/cards/{id}/detail` | OFF | Nest |
| POST | `/admin/cards/{id}/unarchive` | OFF | Nest |
| GET | `/admin/commands` | OFF | Nest |
| GET | `/admin/comments` | OFF | Nest |
| GET | `/admin/comments/{commentId}/revisions` | OFF | Nest |
| DELETE | `/admin/comments/{id}` | OFF | Nest |
| GET | `/admin/demo` | OFF | Nest |
| POST | `/admin/demo/start` | OFF | Nest |
| POST | `/admin/demo/stop` | OFF | Nest |
| GET | `/admin/email-settings` | OFF | Nest |
| PUT | `/admin/email-settings` | OFF | Nest |
| POST | `/admin/email-settings/test` | OFF | Nest |
| GET | `/admin/email-templates` | OFF | Nest |
| DELETE | `/admin/email-templates/{key}` | OFF | Nest |
| PUT | `/admin/email-templates/{key}` | OFF | Nest |
| POST | `/admin/email/send` | OFF | Nest |
| GET | `/admin/entities/{entity}` | OFF | Nest |
| POST | `/admin/entities/{entity}/bulk` | OFF | Nest |
| POST | `/admin/entities/{entity}/{id}/restore` | OFF | Nest |
| GET | `/admin/exports` | OFF | Nest |
| GET | `/admin/exports/{id}/download` | OFF | Nest |
| GET | `/admin/filter-options` | OFF | Nest |
| GET | `/admin/flags` | OFF | Nest |
| PATCH | `/admin/flags/{key}` | OFF | Nest |
| POST | `/admin/maintenance/run` | OFF | Nest |
| GET | `/admin/masters/{id}/allowlist` | OFF | Nest |
| PUT | `/admin/masters/{id}/allowlist` | OFF | Nest |
| GET | `/admin/metrics` | OFF | Nest |
| GET | `/admin/oauth-providers` | OFF | Nest |
| PUT | `/admin/oauth-providers/{provider}` | OFF | Nest |
| GET | `/admin/observability` | OFF | Nest |
| GET | `/admin/ops` | OFF | Nest |
| PUT | `/admin/ops` | OFF | Nest |
| POST | `/admin/queue-ticket` | OFF | Nest |
| GET | `/admin/retention` | OFF | Nest |
| POST | `/admin/retention/purge` | OFF | Nest |
| GET | `/admin/search` | OFF | Nest |
| GET | `/admin/security` | OFF | Nest |
| PUT | `/admin/security` | OFF | Nest |
| POST | `/admin/security/totp` | OFF | Nest |
| POST | `/admin/security/totp/verify` | OFF | Nest |
| GET | `/admin/sessions` | OFF | Nest |
| POST | `/admin/sessions/{id}/revoke` | OFF | Nest |
| GET | `/admin/shares` | OFF | Nest |
| POST | `/admin/shares/{id}/revoke` | OFF | Nest |
| GET | `/admin/throttle-settings` | OFF | Nest |
| PUT | `/admin/throttle-settings` | OFF | Nest |
| GET | `/admin/tokens` | OFF | Nest |
| POST | `/admin/tokens/{id}/revoke` | OFF | Nest |
| GET | `/admin/traffic` | OFF | Nest |
| GET | `/admin/users` | OFF | Nest |
| POST | `/admin/users` | OFF | Nest |
| DELETE | `/admin/users/{id}` | OFF | Nest |
| PATCH | `/admin/users/{id}` | OFF | Nest |
| GET | `/admin/users/{id}/detail` | OFF | Nest |
| GET | `/admin/users/{id}/export` | OFF | Nest |
| POST | `/admin/users/{id}/export` | OFF | Nest |
| POST | `/admin/users/{id}/impersonate` | OFF | Nest |
| POST | `/admin/users/{id}/password/reset` | OFF | Nest |
| POST | `/admin/users/{id}/promote` | OFF | Nest |
| POST | `/admin/users/{id}/sessions/revoke` | OFF | Nest |
| POST | `/admin/users/{id}/tokens/revoke` | OFF | Nest |
| POST | `/admin/users/{id}/verification/resend` | OFF | Nest |
| POST | `/admin/auth/login` | OFF | Nest |
| POST | `/admin/auth/logout` | OFF | Nest |
| GET | `/admin/auth/me` | OFF | Nest |
| POST | `/admin/auth/refresh` | OFF | Nest |
| PUT | `/admin/extensions/{extensionKey}/user-key-pause` | OFF | Nest |
| GET | `/admin/observability/logs` | OFF | Nest |
| GET | `/admin/observability/logs/history` | OFF | Nest |
| PUT | `/admin/observability/logs/retention` | OFF | Nest |
| GET | `/agent-diagnostics/logs` | OFF | findOwnDiagnosticLogs · PAT · 200, 400, 401, 403, 429, 503 |
| GET | `/announcements/active` | OFF | listActiveAnnouncements · UI + PAT · 200, 401, 429 |
| POST | `/announcements/{id}/dismiss` | OFF | dismissAnnouncement · UI + PAT · 200, 400, 401, 404, 409, 429 |
| GET | `/attachments/{attachmentId}/poster` | OFF | downloadAttachmentPoster · UI + PAT · 200, 401, 403, 404, 429 |
| POST | `/auth/email/change/confirm` | OFF | Nest |
| POST | `/auth/email/change/request` | OFF | Nest |
| POST | `/auth/login` | OFF | Nest |
| POST | `/auth/logout` | OFF | Nest |
| POST | `/auth/password` | OFF | changePassword · UI · 200, 400, 401, 403, 429 |
| POST | `/auth/password/reset/confirm` | OFF | confirmPasswordReset · public · 200, 400, 429 |
| POST | `/auth/password/reset/request` | OFF | requestPasswordReset · public · 200, 400, 429, 503 |
| POST | `/auth/refresh` | OFF | Nest |
| POST | `/auth/register` | OFF | registerAccount · public · 201, 202, 400, 403, 409, 429, 503 |
| POST | `/auth/registration/confirm` | OFF | confirmRegistration · public · 200, 400, 403, 404, 429, 503 |
| POST | `/auth/registration/resend` | OFF | resendRegistration · public · 202, 400, 403, 404, 429, 503 |
| POST | `/auth/verify-email` | OFF | Nest |
| POST | `/auth/verify-email/resend` | OFF | Nest |
| GET | `/boards/{boardId}/shares` | OFF | listBoardShares · UI + PAT · 200, 401, 403, 404, 429 |
| POST | `/boards/{boardId}/shares` | OFF | createBoardShare · UI + PAT · 201, 400, 401, 403, 404, 409, 413, 429 |
| DELETE | `/boards/{boardId}/shares/{shareId}` | OFF | revokeBoardShare · UI + PAT · 200, 401, 403, 404, 409, 429 |
| PATCH | `/boards/{boardId}/shares/{shareId}` | OFF | updateBoardShare · UI + PAT · 200, 400, 401, 403, 404, 409, 429 |
| DELETE | `/boards/{boardId}/shares/{shareId}/permanent` | OFF | deleteBoardSharePermanently · UI + PAT · 204, 400, 401, 403, 404, 409, 429 |
| POST | `/boards/{boardId}/shares/{shareId}/refresh` | OFF | refreshBoardShare · UI + PAT · 201, 400, 401, 403, 404, 409, 413, 429 |
| GET | `/boards/{boardId}/invitations` | OFF | listBoardPendingInvitations · UI + PAT · 200, 401, 403, 404, 429 |
| GET | `/boards/{boardId}/members` | OFF | listBoardMembers · UI + PAT · 200, 401, 403, 404, 429 |
| POST | `/boards/{boardId}/members` | OFF | inviteBoardMember · UI + PAT · 201, 400, 401, 403, 404, 409, 429 |
| DELETE | `/boards/{boardId}/members/me` | OFF | leaveBoard · UI · 200, 401, 403, 404, 409, 429 |
| DELETE | `/boards/{boardId}/members/{userId}` | OFF | removeBoardMember · UI + PAT · 200, 401, 403, 404, 409, 429 |
| PATCH | `/boards/{boardId}/members/{userId}` | OFF | updateBoardMember · UI + PAT · 200, 400, 401, 403, 404, 409, 429 |
| POST | `/browser-diagnostics` | OFF | Nest |
| GET | `/invitations` | OFF | Nest |
| POST | `/invitations/{id}/accept` | OFF | Nest |
| POST | `/invitations/{id}/decline` | OFF | Nest |
| GET | `/users/me/notification-settings` | OFF | getNotificationSettings · UI · 200, 401, 403, 429 |
| PATCH | `/users/me/notification-settings` | OFF | updateNotificationSettings · UI · 200, 400, 401, 403, 429 |
| GET | `/auth/oauth/providers` | OFF | Nest |
| GET | `/auth/oauth/{provider}/callback` | OFF | Nest |
| POST | `/auth/oauth/{provider}/link` | OFF | Nest |
| GET | `/auth/oauth/{provider}/start` | OFF | Nest |
| POST | `/boards/{id}/presence` | OFF | Nest |
| GET | `/share/{token}` | OFF | Nest |
| POST | `/share/{token}` | OFF | Nest |
| GET | `/share/{token}/attachments/{attachmentId}/content` | OFF | Nest |
| GET | `/share/{token}/cards/{cardId}/attachments` | OFF | Nest |
| GET | `/share/{token}/cards/{cardId}/comments` | OFF | Nest |
| GET | `/share/{token}/events` | OFF | Nest |
| GET | `/share/{token}/og.png` | OFF | Nest |
| POST | `/share/{token}/{*rest}` | OFF | Nest |
| DELETE | `/users/me` | OFF | deleteAccount · UI · 202, 400, 401, 403, 429 |
| POST | `/users/me/delete/request-code` | OFF | requestAccountDeletionCode · UI · 200, 400, 401, 403, 429 |
