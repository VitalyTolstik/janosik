import { recordBrowserIncident } from "@/utils/browser-diagnostics";
import { supportRequestId } from "@janosik/shared";
import { ApiError } from "@/api/client";

export interface FailureDiagnostics {
  kind: "api" | "network" | "timeout" | "browser" | "missing";
  requestId?: string;
}

export function failureRequestId(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "requestId" in error
    ? supportRequestId(error.requestId)
    : undefined;
}

export function failureDiagnostics(error: unknown): FailureDiagnostics {
  if (error instanceof ApiError) {
    return {
      kind: error.offline ? "network" : error.clientSide ? "browser" : "api",
      requestId: error.requestId,
    };
  }
  return { kind: "browser" };
}

export function timeoutDiagnostics(): FailureDiagnostics {
  return {
    kind: "timeout",
    requestId: recordBrowserIncident("browser.timeout", { deduplicate: false }),
  };
}

export function unavailableDiagnostics(error: unknown): FailureDiagnostics {
  const failure = failureDiagnostics(error);
  if (!(error instanceof ApiError) || error.status !== 503 || failure.requestId)
    return failure;
  return { kind: "browser", requestId: missingServiceCode() };
}

export function missingServiceCode(): string | undefined {
  return recordBrowserIncident("browser.unavailable", { deduplicate: false });
}
