import { ConflictException, Module, type DynamicModule } from "@nestjs/common";
import type {
  BoardCreation,
  Decision,
  DirectIntent,
  NewAccount,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { RuntimeHost } from "../runtime";
import { withSqlPort } from "./transaction-bridge";

/** A definitive policy refusal, distinct from an unavailable host. */
export class WritePolicyDenied extends ConflictException {}

export class PolicyGate {
  constructor(private readonly policy: WritePolicy) {
    if (
      policy?.requires?.protocol !== 4 ||
      policy.requires.boardCommands !== 1 ||
      policy.requires.provisioning !== 1 ||
      policy.requires.directOperations !== 1 ||
      Object.keys(policy.requires).some(
        (key) =>
          ![
            "protocol",
            "boardCommands",
            "provisioning",
            "directOperations",
          ].includes(key),
      ) ||
      typeof policy.direct !== "function" ||
      typeof policy.provision !== "function" ||
      typeof policy.createBoards !== "function" ||
      typeof policy.check !== "function"
    ) {
      throw new Error("Incompatible write policy.");
    }
  }

  async direct(
    tx: Prisma.TransactionClient,
    intent: DirectIntent,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.direct(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async provision(
    tx: Prisma.TransactionClient,
    account: NewAccount,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.provision(port, Object.freeze(account)),
    );
    this.assertAllowed(decision);
  }

  async createBoards(
    tx: Prisma.TransactionClient,
    intent: BoardCreation,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.createBoards(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async check(
    tx: Prisma.TransactionClient,
    intent: ValidatedIntent,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.check(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  private assertAllowed(decision: Decision): void {
    if (decision?.kind === "allow") return;
    if (
      decision?.kind !== "deny" ||
      typeof decision.code !== "string" ||
      !decision.code.trim() ||
      (decision.retryAfter !== undefined &&
        (!Number.isSafeInteger(decision.retryAfter) || decision.retryAfter < 0))
    )
      throw new Error("Invalid policy decision.");
    throw new WritePolicyDenied({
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
