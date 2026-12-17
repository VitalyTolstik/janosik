import { HttpException, Module, type DynamicModule } from "@nestjs/common";
import type {
  BatchAdmission,
  BoardCreation,
  Decision,
  DirectIntent,
  ExecutionIntent,
  NewAccount,
  UploadLimits,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { RuntimeHost } from "../runtime";
import { withSqlPort } from "./transaction-bridge";

/** A definitive policy refusal, distinct from an unavailable host. */
export class WritePolicyDenied extends HttpException {
  constructor(
    body: string | Record<string, unknown> = "Conflict",
    status: 403 | 409 | 413 | 429 = 409,
  ) {
    super(body, status);
  }
}

export class PolicyGate {
  constructor(private readonly policy: WritePolicy) {
    if (
      policy?.requires?.protocol !== 4 ||
      policy.requires.boardCommands !== 5 ||
      policy.requires.provisioning !== 2 ||
      policy.requires.directOperations !== 7 ||
      Object.keys(policy.requires).some(
        (key) =>
          ![
            "protocol",
            "boardCommands",
            "provisioning",
            "directOperations",
          ].includes(key),
      ) ||
      typeof policy.admitExecution !== "function" ||
      typeof policy.admitBatch !== "function" ||
      typeof policy.direct !== "function" ||
      typeof policy.provision !== "function" ||
      typeof policy.createBoards !== "function" ||
      typeof policy.check !== "function"
    ) {
      throw new Error("Incompatible write policy.");
    }
  }

  async admitExecution(
    tx: Prisma.TransactionClient,
    intent: ExecutionIntent,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.admitExecution(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async admitBatch(
    tx: Prisma.TransactionClient,
    intent: BatchAdmission,
  ): Promise<void> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.admitBatch(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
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

  async reserveAttachment(
    tx: Prisma.TransactionClient,
    intent: Extract<DirectIntent, { operation: "attachment.reserve" }>,
  ): Promise<UploadLimits> {
    const decision = await withSqlPort(tx, (port) =>
      this.policy.direct(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
    if (decision.kind !== "allow") throw new Error("Missing upload decision.");
    const limits = decision.uploadLimits;
    if (limits === undefined) return {};
    if (!limits || typeof limits !== "object" || Array.isArray(limits))
      throw new Error("Invalid upload limit.");
    const { fileSize, videoDisabled } = limits;
    if (
      (fileSize !== undefined &&
        (!Number.isSafeInteger(fileSize?.bytes) ||
          fileSize.bytes < 0 ||
          typeof fileSize.code !== "string" ||
          !fileSize.code.trim())) ||
      (videoDisabled !== undefined &&
        (typeof videoDisabled?.code !== "string" || !videoDisabled.code.trim()))
    ) {
      throw new Error("Invalid upload limit.");
    }
    return limits;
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
      (decision.status !== undefined &&
        decision.status !== 403 &&
        decision.status !== 413 &&
        decision.status !== 429) ||
      ((decision.status === 403 || decision.status === 413) &&
        decision.retryAfter !== undefined) ||
      (decision.status === 429 && !decision.retryAfter) ||
      (decision.retryAfter !== undefined &&
        (!Number.isSafeInteger(decision.retryAfter) || decision.retryAfter < 0))
    )
      throw new Error("Invalid policy decision.");
    const body = {
      code: decision.code,
      retryable: decision.status === 429,
      message: "The write policy declined this operation.",
      ...(decision.retryAfter !== undefined
        ? { retryAfter: decision.retryAfter }
        : {}),
    };
    throw new WritePolicyDenied(body, decision.status);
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
