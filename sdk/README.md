# Janosik runtime SDK

The SDK defines the write intent, decision, transaction port and capability versions shared by the server and a trusted host. It has no runtime dependencies. The server owns validation, persistence, transaction boundaries and event delivery.

## Build and load

Use Node.js 24 from the repository root.

```sh
npm ci
npm run prisma:generate -w backend
npm run pack:runtime
```

The two local packages in `.artifacts/runtime` contain CommonJS and TypeScript declarations. Install both archives in the host, use the matching `backend/prisma/schema.prisma` to generate the Prisma client and apply the matching migrations before startup. Host and runtime must resolve one installation of Nest and Prisma. The archives expose only their package roots. They contain no migrations, static site or deployment configuration.

```ts
import { createRuntime } from "@janosik/runtime";

export async function start() {
  const server = await createRuntime({ mode: "standalone" });
  return server;
}
```

Importing the runtime has no startup effects. Call `server.close()` on shutdown. The existing self-hosted entry point always selects standalone mode. For extended mode, supply a Nest dynamic module as `extension` and its exported singleton provider class as `policy`. The provider implements `WritePolicy` and declares `requires` using the SDK's `capabilities`. Missing providers and unsupported capabilities fail startup.

## Write contract

Protocol 4 requires `{ protocol: 4, boardCommands: 5, provisioning: 2, directOperations: 9, policyErrors: 1, policyAudits: 1 }`. Set `readonly requires = capabilities` and implement all six methods below. The runtime rejects incompatible policies at startup. Standalone mode never loads the policy or queries its counters.

An extension can call `tx.recordQuotaAudit?.(fact)` during a policy check. A fact uses a rule revision, a metric token, a quota scope and a decision. Before, after and limit counts are optional. The runtime records allowed observations after the transaction succeeds. A blocking fact is attached to the refusal. For file-size and video restrictions, attach the blocking fact to the matching upload rule so it is recorded if intake actually rejects the upload. These facts appear in the master journal.

Quota audit facts attach to HTTP requests and to background commands that have their own journal attempt. Other background jobs retain their existing operational journal.

`ValidatedIntent.checklistChanges` reports net changes across the batch. A `card` entry counts live lists on that card. A `checklist` entry counts live items in that list. Each entry carries the parent ID and its counts before and after the batch. Archived cards count. A removed parent has zero children. Unchanged counts and user text are omitted.

The server reports the administrator behind a delegated command in `adminId` and identifies the built-in seed batch with `initialBatch`. A claim release carries `releasesClaim`. Creation reports `createdObjects` per board, including persisted import content and excluding internal storage rows. A built-in template counts as one creation and still passes the complete seed batch to `check`.

A denial defaults to HTTP 409. Use `status: 429` with a positive integer `retryAfter` in seconds for temporary limits. Use `status: 403` for a forbidden feature or `status: 413` when a request must be split. Both 403 and 413 forbid a retry delay.

| Method | When the runtime calls it |
| --- | --- |
| `provision(port, account)` | After inserting a user and any initial OAuth identity |
| `createBoards(port, intent)` | After inserting the boards, their accepted owner memberships and any imported content |
| `admitExecution(port, intent)` | At the start of a plan application or run compensation transaction, before membership and board locks |
| `admitBatch(port, intent)` | After replay and run checks, before creating a run or executing a fresh command outside board creation |
| `check(port, intent)` | After validating and applying a batch of fresh commands, including starter commands, card intents, approved plans and reverts |
| `direct(port, intent)` | Inside the transaction that changes a resource outside the command batch, including publication by background workers |

Each method receives a frozen payload and returns a `Promise<Decision>`. Return `{ kind: "allow" }` to continue or `{ kind: "deny", code }` to decline. Use a lowercase snake_case public error code up to 64 characters. A default 409 without quota details may include a nonnegative integer `retryAfter`. The server enforces its own access checks. A policy cannot grant permissions.

### Public quota errors

The optional `quota` field on a refusal or an upload rule (`fileSize` or `videoDisabled`) carries `QuotaDetailsV1`. The runtime validates these fields and returns them in `details.quota` with `X-Janosik-Quota: 1`. An unsupported version or malformed value fails the write. Infrastructure failures return a generic `503 service_unavailable` without counters.

```ts
const refusal: Decision = {
  kind: "deny",
  code: "limit_exceeded",
  quota: {
    version: 1,
    metric: "cards",
    scope: "board",
    unit: "cards/board",
    limit: 12,
    used: 12,
    remaining: 0,
    requested: 1,
  },
};
```

Use `limit_exceeded` for a 409 quota denial and omit the retry delay. A disabled feature returns 403 and an oversized request returns 413. A temporary window returns 429 with `retryAfter` in seconds and a matching `Retry-After` header. The MCP client reports the delay to the caller without automatically resending the write.

Use short public identifiers for `metric`, `unit` and optional `dimension`. The allowed scopes are `account`, `board`, `card`, `checklist` and `comment`. All counts and `resetAt` (Unix milliseconds) are optional nonnegative safe integers. Clients must treat omitted values as unknown. Only include counters the authenticated caller can read. A refusal involving someone else's account can identify the metric, scope, unit and requested amount. Omit private usage, limits, identities and reset times. Provisioning does not expose counters. Keep details out of board events and public shares.

### Accounts

`NewAccount` contains only the generated `userId` and a `source` of `password`, `bootstrap`, `oauth` or `admin`. Use the ID to initialize extension records in the same transaction. An existing account login, OAuth link or duplicate registration skips provisioning. Verification mail and session issuance follow the account commit.

### Boards and imports

`BoardCreation.ownerId` identifies the user receiving the accepted ADMIN membership. For a board created through the master panel, `source` is `admin` and `adminId` identifies the separate master account. For personal access token requests, `apiTokenId` identifies the key. Unused identifiers are `null`.

- A `blank` or `admin` creation has one board with zero initial usage.
- A `template` creation first calls `createBoards` for the empty board, then `check` for the complete starter batch on the same transaction. Initialize ownership and board counts in the first call. Apply the starter content delta in the second.
- An `import` calls `createBoards` once for the entire envelope. Each entry in `boards` contains the new server-side `boardId` and persisted `usage`, including any column added to hold archived cards. Apply the full imported usage here. Imports generate no starter commands. A dry run skips the policy.

A denial at either step rolls back the boards, memberships, command history and extension writes. After a confirmed rollback, the caller can retry with the same `Idempotency-Key`. A successful replay of a stored response skips the policy and publishes no new events. A failure reading a committed board keeps the key reserved.

To enable the workspace board trash in an extended runtime, implement `ownedDeletedBoards(port, { actorId, boardIds })` and handle `board.restore` in `direct`. Return only candidate IDs whose quota owner is `actorId`. The runtime supplies boards where the actor has active membership and checks ownership again in the restore transaction. The hook is optional with `directOperations: 9`. Without it the board trash is empty and restores through the workspace return 404.

### Commands

`ExecutionIntent` identifies the authenticated executor, board and operation (`plan` or `revert`). Human and token callers use the same path. A preview, a pending approval and an ordinary batch do not request an execution permit. A batch can still generate an audit run.

Use a nonblocking, transaction-scoped permit in `admitExecution`. Do not wait for policy row or account locks there. PostgreSQL releases the permit on commit or rollback. The runtime repeats admission on each transaction retry. A preliminary lookup of command IDs and approval state avoids reserving capacity for a likely replay. The runtime checks identities, fingerprints, permissions and approvals again under the board lock. If a pending request becomes eligible between checks, the server returns a retryable HTTP 409 `execution_changed` before applying any changes. In `check`, use `executionKind` to verify the permit for any fresh execution against current policy. An ordinary batch has `executionKind: null`.

`BatchAdmission.submittedCommands` counts every submitted command, including stored entries in a mixed batch. Check request size in `admitBatch` and recheck the current limit in `check`. Exact replays return stored results without a second charge. Built-in board seeds skip `admitBatch` and still reach `check` with `initialBatch: true`.

`ValidatedIntent.claimChanges` contains the first and final stored claim per changed card, including copies, restores and deletions. A claim includes the account ID and its lease expiry in Unix milliseconds. A missing claim is `null`. Compare both sides at the same database instant after locking the affected holders. Renewing a live lease for the same holder leaves the active count unchanged.

The host receives one frozen intent after all fresh commands pass the core checks. Use the batch `before` and `after` totals for capacity decisions. Replacing a card in a full board can temporarily raise the count while leaving the total unchanged. Use `freshCommands` for command budgets. Each entry in `commands` records the operation, ID, request hash, and counts on either side of that step. A fresh no-op has `changed: false`. Exact retries from the same actor and key are omitted.

The intent carries the effective actor, role, key and session identifiers. A master-panel operation uses `actorType: "admin"` and the ID of the board user on whose behalf the command runs. A personal key is distinct from its owner's browser session. Targeted requests use the stable client intent for hashing, including field presence and excluding server-generated lease and position values.

The server reads counts from the transaction's uncommitted rows to account for targeted reads and restores. Totals include archived cards even when their column was deleted. Checklist and attachment totals cover all live cards, including inline and detached description files. A failed policy check rolls back these rows.

### Transaction boundaries

The host must keep usage changes in the same transaction. Acquire any required membership locks by sorted user ID before sorted board IDs. Then lock the policy revision, ownership records by stable ID and usage rows by scope and metric in a consistent order. Do not acquire another board lock from a policy. A denial, invalid decision or exception rolls back the policy writes and the refused mutation. A confirmed rollback releases the approval claim. An uncertain commit keeps the claim reserved. Events are published only after commit.

Use the tagged `port.query` method to bind values on the current transaction. Await every query before returning. Each call gets its own port, which expires when that method returns. The port provides no commit, rollback, event publishing or raw client access. An extension executes in the server process with its database privileges. Only install trusted code.

### Direct operations

Use the `operation` field of `DirectIntent` to distinguish resources. The server supplies identifiers and relevant measurements such as byte counts. Keep user text, invite addresses, key material and file names out of the policy. Check the current schema and policy revision on the supplied port on every call, including background processing. Throw if the host cannot safely decide.

| Area | How to account for a change |
| --- | --- |
| Settings | `profile.update` covers one change to the caller's profile or preferences. `board.agent-policy.update` identifies both the actor and board. A version-only save still advances the policy version without calling the extension. |
| Board trash | `board.restore` identifies the authenticated owner and restored board. Check board growth after the board and its contents are restored inside the transaction. A denial rolls back the restore. |
| Comments | Count the live comments on the card after creation or restoration. An edit uses the existing slot. |
| Shares | Count unrevoked, unexpired live links on the board, including those reactivated by `admin.restore` for a board. Revocation and deletion remain available if a policy fails. |
| Memberships | Count active pending and accepted seats together. For `member.invite`, lock usage and compare `previousExpiry` and `expiresAt` at the same instant as the seat count. Subtract the old active seat and add the requested active seat. An absent row contributes zero and a null expiry is permanent. An identical pending retry skips reservation. Accepting uses the reserved seat. A confirmed refusal releases the approval. A permitted attempt spends it even for an unknown recipient, whose provisional seat and policy writes roll back. Both paths return a masked response. |
| Tokens and sessions | Count active resources from the transaction. A heartbeat can reactivate a stale session. Pausing an existing key does not create a new key. |
| Attachments and exports | Separate upload from processing an existing file. Only a winning publication can finalize a job. An export that fails must release any reservation without replacing a previous result. |
| Administration | Recheck the relevant board and affected rows on a delegated change. Distinguish the administrator from the account whose usage changes. |

`share.capture` checks permission under the board lock before reading the snapshot content or copying files. Its `shareId` is null for creation and the existing ID for refresh. Charge the change once in the subsequent `share.create` or `share.update` call after the write. A refresh omits the metadata fields below.

A metadata PATCH that changes a link sends `share.update` with `previousExpiry` (Unix milliseconds, or null for no expiry). Compare the previous and stored expiry at the same instant to detect reactivation. `accessExpanded` reports an enabled comment or attachment flag, a later expiry or removal of an expiry. `accessReduced` reports the reverse changes. Both can be true in one edit. These flags describe stored options even if a snapshot omitted the content.

`titleChanged` compares the stored titles after normalization without exposing either title. Treat a PATCH as a pure restriction only when `accessReduced` is true and both `accessExpanded` and `titleChanged` are false.

`member.update` and `admin.member.update` run after the membership is written. Read the new expiry by `membershipId` and compare it with `previousExpiry` (Unix milliseconds, or null for a permanent seat). Earlier runtimes may omit this field. `admin.member.add` also runs after the write and has no previous seat.

`invitation.mail` runs inside POST only after a new invitation enters the mail queue. With `membershipChanged: true`, `member.invite` already covered the membership write. With `false`, an identical pending invitation queued a letter without reserving another seat. PATCH reports `member.update.invitationStaged` so policy can check the membership and mail windows together. Duplicate queue entries and SMTP retries do not consume another send. Check sender capacity at reservation even for unknown addresses and charge only a staged letter. A refusal rolls back the transaction. POST keeps its masked response and PATCH reports the refusal.

Comment operations report `characters` in Unicode code points of the stored text, including Markdown. For `comment.update`, `previousCharacters` counts the text read under the board lock immediately before this edit. `textChanged` distinguishes a text replacement from a kind-only edit. A no-op skips the policy. Earlier runtimes may omit these two fields. Neither body is sent to the policy.

`attachment.reserve` runs after access checks and before reading the multipart body. Use the generated attachment ID to reserve a slot. The allowed decision may carry `uploadLimits.fileSize` (bytes and refusal code) or `uploadLimits.videoDisabled` (refusal code). Core applies its own size ceiling and checks media from the stored bytes. Recheck rules and confirm the same slot in `attachment.create`, using the actual size and detected media family. A completed, matching upload replay creates no reservation or attachment. `attachment.cancel` releases pending capacity even if the request, board or slot was closed in the meantime. It can arrive after a successful commit. Make cancellation idempotent and expire reservations abandoned on process shutdown.

`token.create.replacedTokenId` identifies the active key revoked in the same transaction. The new key has the same scopes, expiry, rate setting and pause state. A policy can count one issuance while measuring zero growth in active keys. A refusal rolls back the replacement, revocation and session changes. The port receives IDs only.

`session.start` creates a new generation identified by the session ID. `session.heartbeat` carries the previous persisted heartbeat and distinguishes an explicit heartbeat from an automatic stamp after a write. Serialize renewals with admissions and compare the prior timestamp with the database clock. Automatic stamps can renew a live lease. `session.resume` identifies the session owner independently of the requesting actor and covers explicit resume or a stale heartbeat. Core samples the database clock after its locks when a policy is installed or `AGENT_REQUIRE_SESSION` is enabled. `session.resumeScope` reports a changed board pause or the keys whose pause was cleared. A refusal in any of these checks rolls back the activation. Ending and pausing sessions remain available independently of capacity.

Never refuse a release because an account is over capacity. Derive remaining capacity from live rows, including after security revocation, voluntary departure, erasure and retention sweeps. These housekeeping and safety paths can run independently of the policy. Claims and run reverts already pass through the command contract. The operation inventory in the backend tests records the coordinator or exemption for each handler and worker.

If the policy refuses `attachment.process`, the worker discards the candidate and leaves the job pending. Recovery can retry on a subsequent sweep after 5, 15, 30 and then 60 minutes per consecutive refusal. A longer `retryAfter` in seconds takes precedence. Each process keeps separate delays for preview and transcode. Restarting clears those delays. The database transaction checks the policy again and publishes only the winning result.

Extended mode disables demo creation, execution and cleanup, including previously queued runs.
