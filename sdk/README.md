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

Version 1 covers fresh `ADD_CARD` commands only. After validation, the policy receives frozen facts about the operation under the board lock. The counts include archived cards. A denial or failure aborts the transaction. Replays bypass the policy.

Use the tagged `port.query` method to bind values on the current transaction. Await every query before returning. The port provides no commit, rollback, event publishing or raw client access. An extension executes in the server process with its database privileges. Only install trusted code.
