import { randomUUID } from "node:crypto";
import { supportRequestId, type JournalContext } from "@janosik/shared";
import {
  dependencyState,
  execution,
  operationalEvent,
  parentContext,
} from "./journal-runtime";

type HttpDependency =
  | "oauth_token"
  | "oauth_profile"
  | "journal_read"
  | "journal_write"
  | "journal_retention";

function callContext(
  dependency: HttpDependency | "smtp",
  timeoutMs: number,
): JournalContext {
  const active = execution.getStore();
  return {
    ...parentContext(),
    stage: "outbound",
    dependency,
    protocol: dependency === "smtp" ? "smtp" : "http",
    attemptId: randomUUID(),
    attempt: active?.attempt ?? 1,
    maxAttempts: active?.maxAttempts ?? 1,
    timeoutMs,
  };
}

function timedOut(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" ||
      ("code" in error && error.code === "ETIMEDOUT"))
  );
}

/** One network attempt including consumption. A confirmed status survives a
 * truncated body. No application IDs or metadata are added to the wire. */
export async function outboundHttp<T>(
  dependency: HttpDependency,
  url: string | URL,
  timeoutMs: number,
  init: RequestInit,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const context = callContext(dependency, timeoutMs);
  const method = init.method ?? "GET";
  context.method = ["GET", "PUT", "POST"].includes(method) ? method : "OTHER";
  context.mode = method === "GET" ? "read" : "write";
  const started = Date.now();
  let response: Response | undefined;
  let code = "outbound_no_response";
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    response = await fetch(url, { ...init, signal, redirect: "manual" });
    code =
      response.status >= 300 && response.status < 400
        ? "outbound_redirect"
        : "outbound_response";
    return await consume(response);
  } catch (error) {
    if (signal.aborted || timedOut(error)) code = "outbound_timeout";
    else if (response?.ok) code = "outbound_failed";
    throw error;
  } finally {
    const failed =
      !response || code === "outbound_failed" || code === "outbound_timeout";
    const upstreamRequestId = dependency.startsWith("journal_")
      ? supportRequestId(response?.headers?.get("x-request-id"))
      : undefined;
    operationalEvent(
      {
        event: "outbound.http",
        code,
        level:
          failed || (response?.status ?? 0) >= 500
            ? "error"
            : response?.ok
              ? "info"
              : "warn",
        status: response?.status,
        durationMs: Date.now() - started,
        upstreamRequestId,
        context: {
          ...context,
          responseRequestId: upstreamRequestId,
          response: failed ? "failed" : "complete",
          result:
            code === "outbound_timeout"
              ? "timeout"
              : !response
                ? "no_response"
                : failed
                  ? "interrupted"
                  : undefined,
        },
      },
      execution.getStore()?.refs,
    );
    dependencyState(
      dependency,
      failed || (response?.status ?? 0) >= 500,
      started,
    );
  }
}

function smtpStatus(result: unknown) {
  if (typeof result !== "object" || !result) return;
  const status =
    "responseCode" in result
      ? result.responseCode
      : "response" in result && typeof result.response === "string"
        ? Number(/^([1-5]\d\d)\b/.exec(result.response)?.[1])
        : undefined;
  return typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? status
    : undefined;
}

export async function outboundSmtp(
  send: (() => Promise<unknown>) | undefined,
  timeoutMs: number,
) {
  const context = callContext("smtp", timeoutMs);
  const started = Date.now();
  let code = "smtp_disabled";
  let status: number | undefined;
  try {
    if (!send) return;
    status = smtpStatus(await send());
    code = "smtp_accepted";
  } catch (error) {
    status = smtpStatus(error);
    code = timedOut(error)
      ? "outbound_timeout"
      : status
        ? "smtp_refused"
        : "outbound_no_response";
    throw error;
  } finally {
    const failed = code !== "smtp_disabled" && code !== "smtp_accepted";
    operationalEvent(
      {
        event: "outbound.smtp",
        code,
        level: failed ? "error" : send ? "info" : "warn",
        durationMs: Date.now() - started,
        context: {
          ...context,
          smtpStatus: status,
          response: !send ? undefined : failed ? "failed" : "complete",
        },
      },
      execution.getStore()?.refs,
    );
    if (send) dependencyState("smtp", failed && !status, started);
  }
}
