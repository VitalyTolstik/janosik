import {
  ConflictException,
  HttpException,
  Module,
  type DynamicModule,
} from "@nestjs/common";
import {
  appendQuotaAuditFact,
  readQuotaAuditFact,
  readQuotaDetails,
} from "@janosik/shared";
import type {
  BatchAdmission,
  BoardCreation,
  Decision,
  DirectIntent,
  ExecutionIntent,
  NewAccount,
  QuotaAuditFact,
  QuotaDetailsV1,
  RegistrationAdmission,
  SqlPort,
  UploadLimits,
  ValidatedIntent,
  WritePolicy,
} from "@janosik/sdk";
import type { Prisma } from "@prisma/client";
import type { RuntimeHost } from "../runtime";
import { REGISTRATION_FLOW } from "@/auth/registration-flow";
import {
  isTransactionTimeout,
  isTransientConflict,
} from "./board-write.service";
import { withSqlPort } from "./transaction-bridge";
import { stageQuotaAudits } from "./request-context";
import {
  WritePolicyDenied,
  WritePolicyUnavailable,
} from "./write-policy-errors";

export {
  WritePolicyDenied,
  WritePolicyUnavailable,
} from "./write-policy-errors";

function unavailable(): never {
  throw new WritePolicyUnavailable();
}

function publicCode(code: unknown): code is string {
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code);
}

function publicQuota(raw: unknown): QuotaDetailsV1 | undefined {
  if (raw === undefined) return;
  return readQuotaDetails(raw) ?? unavailable();
}

function redactedAccountQuota(quota: QuotaDetailsV1 | undefined): boolean {
  return (
    quota?.scope === "account" &&
    quota.limit === undefined &&
    quota.used === undefined &&
    quota.reserved === undefined &&
    quota.remaining === undefined &&
    quota.resetAt === undefined
  );
}

function blockedUploadAudit(input: unknown): QuotaAuditFact | undefined {
  const fact = readQuotaAuditFact(input);
  return fact?.decision === "blocked" ? fact : undefined;
}

type PolicyEvaluation = { decision: Decision; audits: QuotaAuditFact[] };

/** Never forward an extension exception's message or data to the client. */
async function evaluate(
  tx: Prisma.TransactionClient,
  callback: (port: SqlPort) => Promise<Decision>,
): Promise<PolicyEvaluation> {
  try {
    const audits: QuotaAuditFact[] = [];
    const decision = await withSqlPort(tx, callback, (input) => {
      const fact = readQuotaAuditFact(input);
      if (fact) appendQuotaAuditFact(audits, fact);
    });
    return { decision, audits };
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
      policy.requires.directOperations !== 9 ||
      policy.requires.policyErrors !== 1 ||
      policy.requires.policyAudits !== 1 ||
      Object.keys(policy.requires).some(
        (key) =>
          ![
            "protocol",
            "boardCommands",
            "provisioning",
            "directOperations",
            "policyErrors",
            "policyAudits",
          ].includes(key),
      ) ||
      typeof policy.admitExecution !== "function" ||
      typeof policy.admitBatch !== "function" ||
      typeof policy.direct !== "function" ||
      (policy.ownedDeletedBoards !== undefined &&
        typeof policy.ownedDeletedBoards !== "function") ||
      (policy.admitRegistration !== undefined &&
        typeof policy.admitRegistration !== "function") ||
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

  async ownedDeletedBoards(
    tx: Prisma.TransactionClient,
    actorId: string,
    boardIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    const resolve = this.policy.ownedDeletedBoards?.bind(this.policy);
    if (!resolve || boardIds.length === 0) return new Set();
    const candidates = new Set(boardIds);
    try {
      const owned = await withSqlPort(tx, (port) =>
        resolve(
          port,
          Object.freeze({ actorId, boardIds: Object.freeze([...boardIds]) }),
        ),
      );
      if (!Array.isArray(owned) || owned.some((id) => !candidates.has(id)))
        unavailable();
      return new Set(owned);
    } catch (error) {
      if (isTransientConflict(error) || isTransactionTimeout(error))
        throw error;
      unavailable();
    }
  }

  get hasDeletedBoardOwnership(): boolean {
    return this.policy.ownedDeletedBoards !== undefined;
  }

  async reserveAttachment(
    tx: Prisma.TransactionClient,
    intent: Extract<DirectIntent, { operation: "attachment.reserve" }>,
  ): Promise<UploadLimits> {
    const evaluation = await evaluate(tx, (port) =>
      this.policy.direct(port, Object.freeze(intent)),
    );
    this.assertAllowed(evaluation);
    const { decision } = evaluation;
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
          audit: blockedUploadAudit(fileSize.audit),
        },
      }),
      ...(videoDisabled && {
        videoDisabled: {
          code: videoDisabled.code,
          quota: publicQuota(videoDisabled.quota),
          audit: blockedUploadAudit(videoDisabled.audit),
        },
      }),
    };
  }

  get hasRegistrationAdmission(): boolean {
    return this.policy.admitRegistration !== undefined;
  }

  async admitRegistration(
    tx: Prisma.TransactionClient,
    intent: RegistrationAdmission,
  ): Promise<void> {
    const admit = this.policy.admitRegistration;
    if (!admit) return;
    const { decision } = await evaluate(tx, (port) =>
      admit.call(this.policy, port, Object.freeze(intent)),
    );
    // Registration failures must not disclose policy codes, audit facts or account data.
    if (decision?.kind !== "allow") unavailable();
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

  private assertAllowed(
    { decision, audits }: PolicyEvaluation,
    discloseQuota = true,
  ): void {
    if (decision?.kind === "allow") {
      if (audits.length)
        stageQuotaAudits(
          audits.filter(({ decision }) => decision !== "blocked"),
        );
      return;
    }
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
      (decision.status === 429 && decision.retryAfter === 0) ||
      (decision.retryAfter !== undefined &&
        (!Number.isSafeInteger(decision.retryAfter) || decision.retryAfter < 0))
    )
      unavailable();
    const quota = publicQuota(decision.quota);
    if (
      decision.status === 429 &&
      decision.retryAfter === undefined &&
      (!discloseQuota || !redactedAccountQuota(quota))
    )
      unavailable();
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
      audits.filter(({ decision }) => decision === "blocked"),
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
        { provide: REGISTRATION_FLOW, useValue: host.registration ?? null },
      ],
      exports: [PolicyGate, REGISTRATION_FLOW],
    };
  }
}
