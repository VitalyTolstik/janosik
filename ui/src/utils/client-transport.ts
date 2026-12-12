import {
  browserSection,
  supportRequestId,
  type BrowserSection,
} from "@janosik/shared";
import { version } from "../../package.json";
import {
  currentSection,
  diagnosticsEnabled,
  newBrowserId,
  recordBrowserIncident,
  type BrowserAttempt,
  type BrowserResult,
} from "./browser-diagnostics";

interface RequestContext {
  operation?: object;
  section?: BrowserSection;
  requestType?: BrowserAttempt["requestType"];
  fetchImpl?: typeof fetch;
}
type ResponseFacts = BrowserAttempt & {
  responseRequestId?: string;
  status?: number;
};

const operations = new WeakMap<object, string>();
const attempts = new WeakMap<object, ResponseFacts>();
const failures = new WeakMap<object, string>();
const signals = new WeakMap<object, AbortSignal>();

/** One token per logical action, including a 401 replay or idempotent retry.
 * Object identity keeps separate sessions and unrelated payloads isolated. */
export function beginAttempt({
  operation,
  section,
  requestType = "json",
}: RequestContext): BrowserAttempt | undefined {
  if (!diagnosticsEnabled()) return;
  const operationId =
    (operation && operations.get(operation)) ?? newBrowserId();
  const attemptId = newBrowserId();
  if (!operationId || !attemptId) return;
  if (operation) operations.set(operation, operationId);
  const attempt = {
    operationId,
    attemptId,
    section: browserSection(section) ?? currentSection(),
    requestType,
  };
  if (operation) attempts.set(operation, attempt);
  return attempt;
}

export function attemptFor(target: object): ResponseFacts | undefined {
  return attempts.get(target);
}

export function failureCode(cause: unknown): string | undefined {
  return typeof cause === "object" && cause !== null
    ? failures.get(cause)
    : undefined;
}

// DOMExceptions may be created in a different realm. Only compare the
// standard names locally, never include the thrown object in diagnostics.
function failureName(cause: unknown) {
  try {
    return typeof cause === "object" && cause !== null && "name" in cause
      ? cause.name
      : undefined;
  } catch {
    return undefined;
  }
}

function report(
  facts: ResponseFacts,
  cause: unknown,
  fallback: BrowserResult,
  signal?: AbortSignal | null,
) {
  const name = failureName(cause);
  const timedOut =
    name === "TimeoutError" ||
    (signal?.aborted && failureName(signal.reason) === "TimeoutError");
  const result = timedOut
    ? "timeout"
    : signal?.aborted || name === "AbortError"
      ? "cancelled"
      : fallback === "no_response" && !navigator.onLine
        ? "offline"
        : fallback;
  const id = recordBrowserIncident(
    timedOut ? "browser.timeout" : "browser.network",
    {
      ...facts,
      result,
    },
  );
  if (id && typeof cause === "object" && cause !== null)
    failures.set(cause, id);
}

/** Correlation travels only to our own server. We do not set X-Request-Id,
 * clone a body, or send a second request to mirror an HTTP response. Keep
 * synchronous fetch construction failures synchronous for the sync queue. */
export function clientFetch(
  url: string,
  init: RequestInit,
  context: RequestContext = {},
): Promise<Response> {
  const fetchImpl = context.fetchImpl ?? fetch;
  if (!diagnosticsEnabled()) return fetchImpl(url, init);
  const target = new URL(url, window.location.href);
  if (
    target.origin !== window.location.origin ||
    target.pathname === "/api/v1/browser-diagnostics"
  )
    return fetchImpl(url, init);
  const attempt = beginAttempt(context);
  if (!attempt) return fetchImpl(url, init);
  const headers = new Headers(init.headers);
  headers.set("X-Operation-Id", attempt.operationId);
  headers.set("X-Attempt-Id", attempt.attemptId);
  headers.set("X-Client-Section", attempt.section);
  headers.set("X-Client-Request", attempt.requestType);
  headers.set("X-Client-Release", version);
  let pending: Promise<Response>;
  try {
    pending = fetchImpl(url, { ...init, headers, mode: "same-origin" });
  } catch (cause) {
    report(attempt, cause, "not_sent", init.signal);
    throw cause;
  }
  return pending.then(
    (response) => {
      const facts = {
        ...attempt,
        status: response.status,
        responseRequestId: supportRequestId(
          response.headers.get("X-Request-Id"),
        ),
      };
      attempts.set(response, facts);
      if (init.signal) signals.set(response, init.signal);
      if (context.operation) attempts.set(context.operation, facts);
      if (attempt.requestType === "stream" && response.body) {
        attempts.set(response.body, facts);
        if (init.signal) signals.set(response.body, init.signal);
      }
      return response;
    },
    (cause: unknown) => {
      report(attempt, cause, "no_response", init.signal);
      throw cause;
    },
  );
}

/** Fetch resolves at headers. A broken response body is a separate outcome
 * even if the status was 200 or the connection delivered some SSE frames. */
export function interrupted(target: object, cause: unknown): void {
  const facts = attemptFor(target);
  if (facts) report(facts, cause, "interrupted", signals.get(target));
}

export function readBody(response: Response, type: "text"): Promise<string>;
export function readBody(response: Response, type: "blob"): Promise<Blob>;
export function readBody(response: Response, type: "json"): Promise<unknown>;
export async function readBody(
  response: Response,
  type: "text" | "blob" | "json",
): Promise<unknown> {
  try {
    return await response[type]();
  } catch (cause) {
    interrupted(response, cause);
    throw cause;
  }
}
