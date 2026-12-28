import { COMMENT_KINDS } from "@janosik/shared";
import { localTransport } from "@/utils/transport-readiness";

const ports = [3847, 3848, 3849] as const;
export const DESKTOP_TOKEN_PAUSE_EVENT = "janosik:desktop-token-paused";

export interface Bootstrap {
  port: (typeof ports)[number];
  accessToken: string;
  mcpEndpointChanged?: boolean;
  nativeExport?: boolean;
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
    ...("mcpEndpointChanged" in value && value.mcpEndpointChanged === true
      ? { mcpEndpointChanged: true }
      : {}),
    ...("nativeExport" in value && value.nativeExport === true
      ? { nativeExport: true }
      : {}),
  };
}

let session: (Bootstrap & { lifetime: AbortController }) | undefined;

/** Only the address may be shared with a chat client. */
export function desktopMcpUrl(): string | null {
  return session ? "http://127.0.0.1:" + session.port + "/mcp" : null;
}

export function desktopMcpEndpointChanged(): boolean {
  return session?.mcpEndpointChanged === true;
}

export function desktopUsesNativeExport(): boolean {
  return session?.nativeExport === true;
}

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
      !/[\p{Cc}/\\]/u.test(id) &&
      encodeURIComponent(id) === encoded
    );
  } catch {
    return false;
  }
}

type Feed = "activity" | "comments" | "revisions" | "notifications";

function validCursor(feed: Feed, cursor: string) {
  if (feed === "revisions") return /^[A-Za-z0-9_-]{1,2048}$/u.test(cursor);
  if (feed === "activity" && /^\d{1,16}:c:[1-9]\d{0,18}$/u.test(cursor))
    return true;
  // The key may contain colons. Its bound is in UTF-16 code units.
  const pattern =
    feed === "activity"
      ? /^\d{1,16}:a:([^\p{Cc}/\\]+)$/u
      : /^\d{1,16}:([^\p{Cc}/\\]+)$/u;
  const match = pattern.exec(cursor);
  return match !== null && match[1].length <= 128;
}

function validPage(params: URLSearchParams, feed: Feed) {
  for (const [key, value] of params) {
    if (params.getAll(key).length !== 1) return false;
    if (key === "limit") {
      if (!/^(?:[1-9]\d?|100)$/u.test(value)) return false;
    } else if (key === "cursor") {
      if (!validCursor(feed, value)) return false;
    } else if (feed === "comments" && key === "kind") {
      if (!COMMENT_KINDS.some((kind) => kind === value)) return false;
    } else if (feed === "notifications" && key === "category") {
      if (!["mentions", "approvals", "system"].includes(value)) return false;
    } else if (feed === "notifications" && key === "unreadOnly") {
      if (value !== "true") return false;
    } else return false;
  }
  return true;
}

// Only expose operations supported by the local service. Extend this list
// alongside each implemented endpoint. All web-only features fail locally.
function permitted(method: string, url: URL, hasQuery: boolean) {
  const path = url.pathname;
  if (path === "/api/v1/boards/ready") return false;
  if (
    path === "/api/v1/boards/search" ||
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]{1,128}\/search$/u.test(path)
  ) {
    const query = url.searchParams;
    return (
      method === "GET" &&
      query.getAll("q").length === 1 &&
      [...query].every(
        ([key, value]) =>
          query.getAll(key).length === 1 &&
          ((key === "q" && value.trim().length > 0 && value.length <= 512) ||
            (path.endsWith("/boards/search")
              ? key === "references" && value === "1"
              : key === "includeMatches" && value === "0")),
      )
    );
  }
  if (path === "/api/v1/boards" && method === "POST") return !hasQuery;
  if (path === "/api/v1/boards/deleted") return method === "GET" && !hasQuery;
  if (/^\/api\/v1\/boards\/deleted\/[A-Za-z0-9_-]{1,128}\/restore$/u.test(path))
    return method === "POST" && !hasQuery;
  const trash =
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]{1,128}\/deleted(?:\/(?:cards|columns|comments|attachments)\/([^/]+)\/restore)?$/u.exec(
      path,
    );
  if (trash)
    return (
      !hasQuery &&
      (trash[1] ? method === "POST" && validId(trash[1]) : method === "GET")
    );
  if (
    method === "DELETE" &&
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]{1,128}$/u.test(path)
  )
    return !hasQuery;
  if (path === "/api/v1/boards/import")
    return (
      method === "POST" &&
      (!hasQuery || /^\?dryRun=(?:1|true|0|false)$/u.test(url.search))
    );
  if (/^\/api\/v1\/boards\/[A-Za-z0-9_-]{1,128}\/export$/u.test(path))
    return method === "GET" && (!hasQuery || url.search === "?attachments=1");
  if (path === "/api/v1/users/me/tokens")
    return !hasQuery && (method === "GET" || method === "POST");
  if (/^\/api\/v1\/agents\/(?:pause|resume)-all$/u.test(path))
    return !hasQuery && method === "POST";
  const key =
    /^\/api\/v1\/users\/me\/tokens\/[A-Za-z0-9_-]{1,128}(\/(?:replace|pause|resume))?$/u.exec(
      path,
    );
  if (key)
    return (
      !hasQuery &&
      (key[1] ? method === "POST" : method === "PATCH" || method === "DELETE")
    );
  if (
    method === "POST" &&
    !hasQuery &&
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/commands(?:\/batch)?$/u.test(path)
  )
    return true;
  const intent =
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]+\/cards\/([^/]+)\/(context|move|claim)$/u.exec(
      path,
    );
  const control =
    /^\/api\/v1\/boards\/[A-Za-z0-9_-]{1,128}\/(agent-policy|approvals|runs|agent-sessions|agents)(?:\/([A-Za-z0-9_-]{1,128})(?:\/(decision|cancel|pause|resume|end|revert)(\/preview)?)?)?$/u.exec(
      path,
    );
  if (control) {
    const [, resource, target, verb, preview] = control;
    if (resource === "agent-policy")
      return !target && !hasQuery && (method === "GET" || method === "PATCH");
    if (resource === "agents")
      return (
        !hasQuery &&
        !verb &&
        method === "POST" &&
        (target === "pause" || target === "resume")
      );
    if (target) {
      if (hasQuery) return false;
      if (!verb) return method === "GET";
      if (method !== "POST" || (preview && verb !== "revert")) return false;
      if (resource === "approvals")
        return verb === "decision" || verb === "cancel";
      if (resource === "runs") return verb === "revert";
      return verb === "pause" || verb === "resume" || verb === "end";
    }
    if (method !== "GET") return false;
    if (resource === "agent-sessions")
      return !hasQuery || url.search === "?active=1";
    return (
      !hasQuery ||
      [...url.searchParams].every(([key, value]) => {
        if (url.searchParams.getAll(key).length !== 1) return false;
        if (key === "limit") return /^(?:[1-9]\d?|100)$/u.test(value);
        return (
          resource === "runs" &&
          key === "cursor" &&
          /^[A-Za-z0-9_-]{1,128}$/u.test(value)
        );
      })
    );
  }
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
  const files = /^\/api\/v1\/cards\/([^/]+)\/attachments$/u.exec(path);
  if (files) {
    if (!validId(files[1])) return false;
    if (method === "GET") return !hasQuery || url.search === "?detached=1";
    return (
      method === "POST" &&
      (!hasQuery ||
        url.search === "?inline=1" ||
        url.search === "?description=1")
    );
  }
  const file =
    /^\/api\/v1\/attachments\/[A-Za-z0-9_-]{1,128}(?:\/(content|thumbnail))?$/u.exec(
      path,
    );
  if (file)
    return file[1]
      ? method === "GET" && !hasQuery
      : method === "DELETE" && (!hasQuery || url.search === "?unused=1");
  const comments = /^\/api\/v1\/cards\/([^/]+)\/comments$/u.exec(path);
  if (comments)
    return (
      validId(comments[1]) &&
      (method === "GET"
        ? validPage(url.searchParams, "comments")
        : method === "POST" && !hasQuery)
    );
  const comment = /^\/api\/v1\/comments\/([^/]+)$/u.exec(path);
  if (comment)
    return (
      !hasQuery &&
      (method === "PATCH" || method === "DELETE") &&
      validId(comment[1])
    );
  if (method === "POST" && !hasQuery) {
    if (path === "/api/v1/users/me/notifications/read-all") return true;
    const mark =
      /^\/api\/v1\/users\/me\/notifications\/([^/]+)\/(?:read|unread)$/u.exec(
        path,
      );
    return mark !== null && validId(mark[1]);
  }
  if (method !== "GET") return false;
  if (path === "/api/v1/users/me/events") return !hasQuery;
  if (/^\/api\/v1\/boards\/[A-Za-z0-9_-]{1,128}\/events$/u.test(path)) {
    const stream =
      /^\?since=(0|[1-9]\d{0,15})&client=[A-Za-z0-9_-]{1,128}&presence=0$/u.exec(
        url.search,
      );
    return stream !== null && Number.isSafeInteger(Number(stream[1]));
  }
  if (path === "/api/v1/users/me/notifications")
    return validPage(url.searchParams, "notifications");
  const revisions =
    /^\/api\/v1\/(?:cards\/([^/]+)\/)?comments\/([^/]+)\/revisions$/u.exec(
      path,
    );
  if (revisions)
    return (
      (revisions[1] === undefined || validId(revisions[1])) &&
      validId(revisions[2]) &&
      validPage(url.searchParams, "revisions")
    );
  const activity = /^\/api\/v1\/(?:boards|cards)\/([^/]+)\/activity$/u.exec(
    path,
  );
  if (activity)
    return validId(activity[1]) && validPage(url.searchParams, "activity");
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
  const result = fetch(url.href, {
    ...init,
    headers,
    mode: "cors",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: init.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime,
  });
  const write = init.method && init.method !== "GET" && init.method !== "HEAD";
  // ServerSync tracks the final outcome of command retries itself.
  return write && !url.pathname.endsWith("/commands") && localTransport
    ? localTransport.trackWrite(result)
    : result;
}

export function readBody(response: Response, type: "json" | "text" | "blob") {
  return response[type]();
}

// The shared queue also uses the web transport for incident correlation.
export function beginAttempt() {}
export function attemptFor() {}
export function failureCode() {}
export function interrupted() {}
