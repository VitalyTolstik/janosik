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

Protocol 3 requires `{ protocol: 3, boardCommands: 1, provisioning: 1 }`. Set `readonly requires = capabilities` and implement all three methods below. A protocol 2 host must add both provisioning methods before upgrading. The runtime rejects incompatible policies at startup. Standalone mode never loads the policy or queries its counters.

| Method | When the runtime calls it |
| --- | --- |
| `provision(port, account)` | After inserting a user and any initial OAuth identity |
| `createBoards(port, intent)` | After inserting the boards, their accepted owner memberships and any imported content |
| `check(port, intent)` | After validating and applying a batch of fresh commands, including starter commands, card intents, approved plans and reverts |

Each method receives a frozen payload and returns a `Promise<Decision>`. Return `{ kind: "allow" }` to continue or `{ kind: "deny", code }` to decline. Use a nonempty public error code and an optional nonnegative integer `retryAfter`. The server enforces its own access checks. A policy cannot grant permissions.

### Accounts

`NewAccount` contains only the generated `userId` and a `source` of `password`, `bootstrap`, `oauth` or `admin`. Use the ID to initialize extension records in the same transaction. An existing account login, OAuth link or duplicate registration skips provisioning. Verification mail and session issuance follow the account commit.

### Boards and imports

`BoardCreation.ownerId` identifies the user receiving the accepted ADMIN membership. For a board created through the master panel, `source` is `admin` and `adminId` identifies the separate master account. For personal access token requests, `apiTokenId` identifies the key. Unused identifiers are `null`.

- A `blank` or `admin` creation has one board with zero initial usage.
- A `template` creation first calls `createBoards` for the empty board, then `check` for the complete starter batch on the same transaction. Initialize ownership and board counts in the first call. Apply the starter content delta in the second.
- An `import` calls `createBoards` once for the entire envelope. Each entry in `boards` contains the new server-side `boardId` and persisted `usage`, including any column added to hold archived cards. Apply the full imported usage here. Imports generate no starter commands. A dry run skips the policy.

A denial at either step rolls back the boards, memberships, command history and extension writes. After a confirmed rollback, the caller can retry with the same `Idempotency-Key`. A successful replay of a stored response skips the policy and publishes no new events. A failure reading a committed board keeps the key reserved.

### Commands

The host receives one frozen intent after all fresh commands pass the core checks. Use the batch `before` and `after` totals for capacity decisions. Replacing a card in a full board can temporarily raise the count while leaving the total unchanged. Use `freshCommands` for command budgets. Each entry in `commands` records the operation, ID, request hash, and counts on either side of that step. A fresh no-op has `changed: false`. Exact retries from the same actor and key are omitted.

The intent carries the effective actor, role, key and session identifiers. A master-panel operation uses `actorType: "admin"` and the ID of the board user on whose behalf the command runs. A personal key is distinct from its owner's browser session. Targeted requests use the stable client intent for hashing, including field presence and excluding server-generated lease and position values.

The server reads counts from the transaction's uncommitted rows to account for targeted reads and restores. Totals include archived cards even when their column was deleted. Checklist totals cover all live cards. A failed policy check rolls back these rows.

### Transaction boundaries

The host must keep usage changes in the same transaction. Acquire any required membership locks by sorted user ID before sorted board IDs. Then lock the policy revision, ownership records by stable ID and usage rows by scope and metric in a consistent order. Do not acquire another board lock from a policy. A denial, invalid decision or exception during a policy call rolls back the transaction, including usage and any approval consumption. Events are published only after commit.

Use the tagged `port.query` method to bind values on the current transaction. Await every query before returning. Each call gets its own port, which expires when that method returns. The port provides no commit, rollback, event publishing or raw client access. An extension executes in the server process with its database privileges. Only install trusted code.

Separate membership changes, invitations, sharing, comments, keys, sessions, attachments, media processing and maintenance jobs remain outside these hooks. Extended mode disables demo creation, execution and cleanup, including previously queued runs.
