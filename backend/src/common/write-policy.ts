import { ConflictException, Module, type DynamicModule } from "@nestjs/common";
import type { ValidatedIntent, WritePolicy } from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { RuntimeHost } from "../runtime";
import { withSqlPort } from "./transaction-bridge";

export class PolicyGate {
  constructor(private readonly policy: WritePolicy) {
    if (
      policy?.requires?.protocol !== 2 ||
      policy.requires.boardCommands !== 1 ||
      Object.keys(policy.requires).some(
        (key) => key !== "protocol" && key !== "boardCommands",
      ) ||
      typeof policy.check !== "function"
    ) {
      throw new Error("Incompatible write policy.");
    }
  }

  async check(
    tx: Prisma.TransactionClient,
    intent: ValidatedIntent,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.check(port, Object.freeze(intent)),
    );
    if (decision?.kind === "allow") return;
    if (
      decision?.kind !== "deny" ||
      typeof decision.code !== "string" ||
      !decision.code.trim() ||
      (decision.retryAfter !== undefined &&
        (!Number.isSafeInteger(decision.retryAfter) || decision.retryAfter < 0))
    )
      throw new Error("Invalid policy decision.");
    throw new ConflictException({
      code: decision.code,
      retryable: false,
      message: "The write policy declined this operation.",
      ...(decision.retryAfter !== undefined
        ? { retryAfter: decision.retryAfter }
        : {}),
    });
  }
}

@Module({})
export class WritePolicyModule {
  static register(
    host: Extract<RuntimeHost, { mode: "extended" }>,
  ): DynamicModule {
    return {
      module: WritePolicyModule,
      global: true,
      imports: [host.extension],
      providers: [
        {
          provide: PolicyGate,
          inject: [host.policy],
          useFactory: (policy: WritePolicy) => new PolicyGate(policy),
        },
      ],
      exports: [PolicyGate],
    };
  }
}
