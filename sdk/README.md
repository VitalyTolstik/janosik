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

Protocol 2 requires `boardCommands: 1`. All fresh commands reach the policy through the same transaction, including card intents, approved plans and reverts. The server validates access and command rules first. A policy can refuse a write but cannot grant permissions. Standalone mode never loads the policy or queries its counters.

The host receives one frozen intent after all fresh commands pass the core checks. Use the batch `before` and `after` totals for capacity decisions. Replacing a card in a full board can temporarily raise the count while leaving the total unchanged. Use `freshCommands` for command budgets. Each entry in `commands` records the operation, ID, request hash, and counts on either side of that step. A fresh no-op has `changed: false`. Exact retries from the same actor and key are omitted.

The intent carries the effective actor, role, key and session identifiers. A master-panel operation uses `actorType: "admin"` and the ID of the board user on whose behalf the command runs. A personal key is distinct from its owner's browser session. Targeted requests use the stable client intent for hashing, including field presence and excluding server-generated lease and position values.

The server reads counts from the transaction's uncommitted rows to account for targeted reads and restores. Totals include archived cards even when their column was deleted. Checklist totals cover all live cards. A failed policy check rolls back these rows.

The host must keep usage changes in the same transaction. Acquire any required membership locks by sorted user ID before sorted board IDs. Then lock the policy revision, ownership records by stable ID and usage rows by scope and metric in a consistent order. Do not acquire another board lock from a policy. Any failure rolls back the batch, usage and approval consumption. Events are published only after commit.

| Write path | Coverage |
| --- | --- |
| Single and batch commands, targeted intents, approved commands and reversals | One call per batch containing fresh commands |
| Account creation, board creation and import, membership, invitations, sharing, comments, keys and sessions | Separate service transactions outside this contract |
| Attachments, media processing, background and maintenance jobs | Require their own transaction boundaries and retry handling |

Having a command policy alone does not enforce limits on the other paths.

Use the tagged `port.query` method to bind values on the current transaction. Await every query before returning. The port provides no commit, rollback, event publishing or raw client access. An extension executes in the server process with its database privileges. Only install trusted code.
