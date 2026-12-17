import {
  ConflictException,
  HttpException,
  Module,
  ServiceUnavailableException,
  type DynamicModule,
} from "@nestjs/common";
import { readQuotaDetails } from "@janosik/shared";
import type {
  BatchAdmission,
  BoardCreation,
  Decision,
  DirectIntent,
  ExecutionIntent,
  NewAccount,
  QuotaDetailsV1,
  SqlPort,
  UploadLimits,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { RuntimeHost } from "../runtime";
import {
  isTransactionTimeout,
  isTransientConflict,
} from "./board-write.service";
import { withSqlPort } from "./transaction-bridge";

/** A definitive policy refusal, distinct from an unavailable host. */
export class WritePolicyDenied extends HttpException {
  constructor(
    body: string | Record<string, unknown> = "Conflict",
    status: 403 | 409 | 413 | 429 = 409,
    readonly quota?: QuotaDetailsV1,
  ) {
    super(
      quota && typeof body === "object"
        ? { ...body, details: { quota } }
        : body,
      status,
    );
  }
}

function unavailable(): never {
  throw new ServiceUnavailableException({
    code: "service_unavailable",
    message: "The service is temporarily unavailable.",
    retryable: true,
  });
}

function publicCode(code: unknown): code is string {
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code);
}

function publicQuota(raw: unknown): QuotaDetailsV1 | undefined {
  if (raw === undefined) return;
  return readQuotaDetails(raw) ?? unavailable();
}

/** Never forward an extension exception's message or data to the client. */
async function evaluate(
  tx: Prisma.TransactionClient,
  callback: (port: SqlPort) => Promise<Decision>,
): Promise<Decision> {
  try {
    return await withSqlPort(tx, callback);
  } catch (error) {
    if (error instanceof ConflictException) {
      const body = error.getResponse();
      if (
        typeof body === "object" &&
        "code" in body &&
        body.code === "idempotency_conflict"
      ) {
        throw new ConflictException({
          code: "idempotency_conflict",
          message:
            "This operation identity was already used with different data.",
          retryable: false,
        });
      }
    }
    // Let the transaction owner retry serialization conflicts and map timeouts.
    if (
      !(error instanceof HttpException) &&
      (isTransientConflict(error) || isTransactionTimeout(error))
    )
      throw error;
    unavailable();
  }
}

export class PolicyGate {
  constructor(private readonly policy: WritePolicy) {
    if (
      policy?.requires?.protocol !== 4 ||
      policy.requires.boardCommands !== 5 ||
      policy.requires.provisioning !== 2 ||
      policy.requires.directOperations !== 7 ||
      policy.requires.policyErrors !== 1 ||
      Object.keys(policy.requires).some(
        (key) =>
          ![
            "protocol",
            "boardCommands",
            "provisioning",
            "directOperations",
            "policyErrors",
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
    const decision = await evaluate(tx, (port) =>
      this.policy.admitExecution(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async admitBatch(
    tx: Prisma.TransactionClient,
    intent: BatchAdmission,
  ): Promise<void> {
    const decision = await evaluate(tx, (port) =>
      this.policy.admitBatch(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async direct(
    tx: Prisma.TransactionClient,
    intent: DirectIntent,
  ): Promise<void> {
    const decision = await evaluate(tx, (port) =>
      this.policy.direct(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async reserveAttachment(
    tx: Prisma.TransactionClient,
    intent: Extract<DirectIntent, { operation: "attachment.reserve" }>,
  ): Promise<UploadLimits> {
    const decision = await evaluate(tx, (port) =>
      this.policy.direct(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
    if (decision.kind !== "allow") unavailable();
    const limits = decision.uploadLimits;
    if (limits === undefined) return {};
    if (!limits || typeof limits !== "object" || Array.isArray(limits))
      unavailable();
    const { fileSize, videoDisabled } = limits;
    if (
      (fileSize !== undefined &&
        (!Number.isSafeInteger(fileSize?.bytes) ||
          fileSize.bytes < 0 ||
          !publicCode(fileSize.code))) ||
      (videoDisabled !== undefined && !publicCode(videoDisabled?.code))
    ) {
      unavailable();
    }
    return {
      ...(fileSize && {
        fileSize: {
          bytes: fileSize.bytes,
          code: fileSize.code,
          quota: publicQuota(fileSize.quota),
        },
      }),
      ...(videoDisabled && {
        videoDisabled: {
          code: videoDisabled.code,
          quota: publicQuota(videoDisabled.quota),
        },
      }),
    };
  }

  async provision(
    tx: Prisma.TransactionClient,
    account: NewAccount,
  ): Promise<void> {
    const decision = await evaluate(tx, (port) =>
      this.policy.provision(port, Object.freeze(account)),
    );
    // The new user does not yet have an authenticated session.
    this.assertAllowed(decision, false);
  }

  async createBoards(
    tx: Prisma.TransactionClient,
    intent: BoardCreation,
  ): Promise<void> {
    const decision = await evaluate(tx, (port) =>
      this.policy.createBoards(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  async check(
    tx: Prisma.TransactionClient,
    intent: ValidatedIntent,
  ): Promise<void> {
    const decision = await evaluate(tx, (port) =>
      this.policy.check(port, Object.freeze(intent)),
    );
    this.assertAllowed(decision);
  }

  private assertAllowed(decision: Decision, discloseQuota = true): void {
    if (decision?.kind === "allow") return;
    if (
      decision?.kind !== "deny" ||
      !publicCode(decision.code) ||
      (decision.quota !== undefined &&
        decision.status === undefined &&
        (decision.code !== "limit_exceeded" ||
          decision.retryAfter !== undefined)) ||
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
      unavailable();
    const quota = publicQuota(decision.quota);
    const body = {
      code: decision.code,
      retryable: decision.status === 429,
      message: "The write policy declined this operation.",
      ...(decision.retryAfter !== undefined
        ? { retryAfter: decision.retryAfter }
        : {}),
    };
    throw new WritePolicyDenied(
      body,
      decision.status,
      discloseQuota ? quota : undefined,
    );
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
