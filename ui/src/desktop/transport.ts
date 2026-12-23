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

// Only expose operations supported by the local service. Extend this list
// alongside each implemented endpoint. All web-only features fail locally.
function permitted(method: string, path: string) {
  if (method === "POST")
    return /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/commands$/u.test(path);
  if (method !== "GET") return false;
  const detail =
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/(?:cards|epics)\/([^/]+)$/u.exec(path);
  if (detail) {
    try {
      const id = decodeURIComponent(detail[1]);
      return (
        id.length <= 128 &&
        !/[/\\]/u.test(id) &&
        encodeURIComponent(id) === detail[1]
      );
    } catch {
      return false;
    }
  }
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
    url.hash ||
    (init.method === "POST" && url.search) ||
    !permitted(init.method ?? "GET", url.pathname)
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
