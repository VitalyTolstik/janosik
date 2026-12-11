import { ApiError } from "@/api/client";

export interface FailureDiagnostics {
  kind: "api" | "network" | "timeout" | "browser" | "missing";
  requestId?: string;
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
