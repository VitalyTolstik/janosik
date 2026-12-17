import { HttpException, ServiceUnavailableException } from "@nestjs/common";
import type { QuotaAuditFact, QuotaDetailsV1 } from "@janosik/sdk";

/** A definitive policy refusal, distinct from an unavailable host. */
export class WritePolicyDenied extends HttpException {
  constructor(
    body: string | Record<string, unknown> = "Conflict",
    readonly quotaStatus: 403 | 409 | 413 | 429 = 409,
    readonly quota?: QuotaDetailsV1,
    private readonly audits?: readonly QuotaAuditFact[],
  ) {
    super(
      quota && typeof body === "object"
        ? { ...body, details: { quota } }
        : body,
      quotaStatus,
    );
  }

  quotaAudits(): readonly QuotaAuditFact[] | undefined {
    return this.audits;
  }
}

export class WritePolicyUnavailable extends ServiceUnavailableException {
  constructor() {
    super({
      code: "service_unavailable",
      message: "The service is temporarily unavailable.",
      retryable: true,
    });
  }
}
