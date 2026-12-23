import { localTransport } from "@/utils/transport-readiness";

const ports = [3847, 3848, 3849] as const;

export interface Bootstrap {
  port: (typeof ports)[number];
  accessToken: string;
}

export function parseBootstrap(value: unknown): Bootstrap {
  if (
    !value ||
    typeof value !== "object" ||
    !("port" in value) ||
    !ports.some((p) => p === value.port) ||
    !("accessToken" in value) ||
    typeof value.accessToken !== "string" ||
    !/^[A-Za-z0-9_-]{32,128}$/u.test(value.accessToken)
  )
    throw new Error("Invalid desktop session");
  return {
    port: value.port as Bootstrap["port"],
    accessToken: value.accessToken,
  };
}

let session: (Bootstrap & { lifetime: AbortController }) | undefined;

/** Never persist a bearer or try a different port after a failure. */
export function bindSession(bootstrap: Bootstrap) {
  const next = {
    ...parseBootstrap(bootstrap),
    lifetime: new AbortController(),
  };
  session?.lifetime.abort();
  session = next;
  localTransport?.setReady(true);
  return () => {
    next.lifetime.abort();
    if (session === next) {
      session = undefined;
      localTransport?.setReady(false);
    }
  };
}

function validId(encoded: string) {
  try {
    const id = decodeURIComponent(encoded);
    return (
      id.length <= 128 &&
      !/[/\\]/u.test(id) &&
      !id.includes("\0") &&
      encodeURIComponent(id) === encoded
    );
  } catch {
    return false;
  }
}

function activityPage(params: URLSearchParams) {
  for (const [key, value] of params) {
    if (params.getAll(key).length !== 1) return false;
    if (key === "limit") {
      if (!/^(?:[1-9]\d?|100)$/u.test(value)) return false;
    } else if (key === "cursor") {
      if (/^\d{1,16}:c:[1-9]\d{0,18}$/u.test(value)) continue;
      // Only the first two colons delimit fields. The id is bounded in UTF-16 units.
      const activity = /^\d{1,16}:a:([^\p{Cc}/\\]+)$/u.exec(value);
      if (!activity || activity[1].length > 128) return false;
    } else return false;
  }
  return true;
}

// Only expose operations supported by the local service. Extend this list
// alongside each implemented endpoint. All web-only features fail locally.
function permitted(method: string, url: URL, hasQuery: boolean) {
  const path = url.pathname;
  if (
    method === "POST" &&
    !hasQuery &&
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/commands(?:\/batch)?$/u.test(path)
  )
    return true;
  const intent =
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/cards\/([^/]+)\/(context|move)$/u.exec(
      path,
    );
  if (intent)
    return (
      !hasQuery &&
      method === (intent[2] === "context" ? "GET" : "POST") &&
      validId(intent[1])
    );
  const detail =
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/(cards|epics)\/([^/]+)$/u.exec(path);
  if (detail)
    return (
      (method === "GET" ||
        (method === "PATCH" && !hasQuery && detail[1] === "cards")) &&
      validId(detail[2])
    );
  if (method !== "GET") return false;
  const activity = /^\/api\/v1\/cards\/([^/]+)\/activity$/u.exec(path);
  if (activity) return validId(activity[1]) && activityPage(url.searchParams);
  return (
    path === "/api/v1/auth/config" ||
    path === "/api/v1/auth/me" ||
    path === "/api/v1/boards" ||
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/cards\/by-key\/[A-Za-z0-9]{1,12}-\d{1,16}$/u.test(
      path,
    ) ||
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+(?:\/(?:summary|cards))?$/u.test(path)
  );
}

export async function clientFetch(input: string, init: RequestInit = {}) {
  const current = session;
  if (!current || !input.startsWith("/api/v1/"))
    throw new Error("Unavailable local route");
  const origin = "http://127.0.0.1:" + current.port;
  const url = new URL(input, origin);
  if (
    url.origin !== origin ||
    input.split("?", 1)[0] !== url.pathname ||
    input.includes("#") ||
    !permitted(init.method ?? "GET", url, input.includes("?"))
  )
    throw new Error("Unavailable local route");

  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + current.accessToken);
  const lifetime = current.lifetime.signal;
  return fetch(url.href, {
    ...init,
    headers,
    mode: "cors",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: init.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime,
  });
}

export function readBody(response: Response, type: "json" | "text" | "blob") {
  return response[type]();
}

// The shared queue also uses the web transport for incident correlation.
export function beginAttempt() {}
export function attemptFor() {}
export function failureCode() {}
export function interrupted() {}
