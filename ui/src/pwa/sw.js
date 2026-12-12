/* Janosik service worker.
 *
 * Not part of the app bundle: this file is never imported. The build reads
 * it from here, stamps `CACHE_VERSION` with a hash of the emitted assets and
 * `PRECACHE_ASSETS` with the hashed entry assets, then writes it to
 * `dist/sw.js` (vite/sw-plugin.ts) — so every deploy gets a fresh cache name
 * and `activate` drops the previous deploy's caches.
 *
 * Strategy:
 *  - app shell ("/", the SPA entry): network-first, cache fallback — a
 *    fresh index.html points at the current hashed assets, a cached one
 *    keeps the app bootable offline;
 *  - entry assets (/assets/index-*.js, react-*.js, the entry CSS, …):
 *    precached during `install`, so the very first visit is enough to boot
 *    the app offline (the worker does not control that first page load, so
 *    runtime caching alone would miss them);
 *  - other hashed build output (/assets/*): cache-first — filenames are
 *    content-hashed, so a cached response is immutable and lazy chunks
 *    (editor, calendar) land in the cache the first time they load;
 *  - the shell's other static files (manifest, icons): cache-first.
 *
 * The API shares the origin, so it is never intercepted: caching it
 * cache-first would freeze boards on stale data, replay one account's
 * responses into another session in the same profile and buffer the
 * infinite SSE stream. Requests under `/api/`, carrying `Authorization` or
 * asking for `text/event-stream` go straight to the network, uncached.
 *
 * Only successful responses are cached: a 500 from a half-deployed server
 * or a 404 behind a captive portal would otherwise be pinned as the app
 * shell forever, and the "offline" fallback would replay the error page.
 */
const CACHE_VERSION = "__CACHE_VERSION__";
const CACHE_PREFIX = "janosik-";
/*
 * The app's deploy base (`/app/` in the self-host image, `/` standalone),
 * stamped by the build (vite/sw-plugin.ts). The worker is registered under
 * this base, so its scope is exactly the app — never the marketing site.
 */
const BASE = "__BASE__";
const APP_SHELL_URL = BASE;
const RELEASE = "__CLIENT_RELEASE__";

/*
 * The build stamps the hashed entry assets here (vite/sw-plugin.ts); it stays
 * empty when the source is read directly, e.g. by the unit tests.
 */
const PRECACHE_ASSETS = [];

/** Fallback for requests the cache cannot satisfy while offline. */
function offlineResponse() {
  return new Response("Offline", {
    status: 503,
    headers: { "Content-Type": "text/plain" },
  });
}

function offlineNavigation(request, url) {
  const lang =
    url.searchParams.get("lng") ||
    request.headers?.get("Accept-Language") ||
    "";
  const document = /^ru(?:[-;,]|$)/i.test(lang)
    ? "__OFFLINE_DOCUMENT_RU__"
    : "__OFFLINE_DOCUMENT_EN__";
  const theme = url.searchParams.get("theme");
  return new Response(
    theme === "dark" || theme === "light"
      ? document.replace("<html ", `<html data-theme="${theme}" `)
      : document,
    {
      status: 503,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-__OFFLINE_SCRIPT_HASH__'; base-uri 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

/** Shell files (beyond the entry) that are safe to cache at runtime. */
const STATIC_SHELL_PATHS = new Set([
  BASE + "manifest.webmanifest",
  BASE + "icon.svg",
  BASE + "favicon.ico",
]);
const STATIC_SHELL_PREFIXES = [BASE + "assets/", BASE + "icons/"];

/*
 * The API is same-origin, so it must never be intercepted: cache-first would
 * pin stale board data, replay one session's responses into another and
 * buffer the SSE stream. Authenticated and streaming requests are equally
 * off-limits.
 */
function isApiOrStream(request, url) {
  if (url.pathname.startsWith("/api/")) return true;
  const headers = request.headers;
  if (headers && headers.get("Authorization")) return true;
  if (headers && (headers.get("Accept") || "").includes("text/event-stream")) {
    return true;
  }
  return false;
}

/** True for the shell's static files: hashed build output, manifest, icons. */
function isStaticShellAsset(url) {
  return (
    STATIC_SHELL_PATHS.has(url.pathname) ||
    STATIC_SHELL_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
  );
}

async function precacheFailure(attempt) {
  const row = self.crypto?.randomUUID
    ? {
        ...attempt,
        requestId: "web_" + self.crypto.randomUUID(),
        event: "browser.pwa_precache",
        section: "app",
        release: RELEASE,
        queuedAt: Date.now(),
      }
    : undefined;
  if (row) await storeIncident(row);
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of clients) {
    if (new URL(client.url).pathname.startsWith(BASE)) {
      client.postMessage(
        row
          ? { type: "JANOSIK_DIAGNOSTIC", row }
          : { type: "JANOSIK_PRECACHE_FAILED" },
      );
    }
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then(
        (cache) => {
          const operation = self.crypto?.randomUUID?.();
          // Keep the exact failed attempts. A single addAll rejection cannot
          // distinguish a failed shell from a missing build asset.
          return Promise.all(
            [APP_SHELL_URL, ...PRECACHE_ASSETS].map(async (path) => {
              const attempt = startAttempt(
                path === APP_SHELL_URL ? "document" : "asset",
                operation,
              );
              try {
                await cache.add(
                  attempt
                    ? new Request(new URL(path, self.location.origin), {
                        headers: attemptHeaders(attempt),
                        mode: "same-origin",
                      })
                    : path,
                );
              } catch {
                await precacheFailure(attempt);
              }
            }),
          );
        },
        () => precacheFailure(),
      )
      .catch(() => {}),
    // No unconditional `skipWaiting` (TASK-151, C5): a deploy used to take
    // over open tabs at once, and an old tab asking for its lazy chunk got
    // the new deploy's `index.html` (200) instead of the chunk → SyntaxError
    // → the whole app crashed. The page decides when to apply the update
    // (`{ type: "SKIP_WAITING" }`); the previous cache stays readable below,
    // so even an old tab that was claimed keeps its chunks.
  );
});

/** Apply a waiting update on the page's request. */
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
  if (event.data?.type === "JANOSIK_DIAGNOSTICS_PENDING" && event.source) {
    event.waitUntil(drainIncidents(event.source));
  }
  if (
    event.data?.type === "JANOSIK_DIAGNOSTICS_ACK" &&
    typeof event.data.id === "string" &&
    incidentId.test(event.data.id)
  ) {
    event.waitUntil(
      caches
        .open(META_CACHE)
        .then((cache) => cache.delete(PENDING_PREFIX + event.data.id))
        .catch(() => {}),
    );
  }
});

const META_CACHE = "janosik-meta";
const ACTIVE_KEY = self.location.origin + BASE + "__active__";

const PENDING_PREFIX = self.location.origin + BASE + "__incident__/";
const incidentId = /^web_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function startAttempt(requestType, operationId = self.crypto?.randomUUID?.()) {
  if (!operationId) return;
  return {
    operationId,
    attemptId: self.crypto.randomUUID(),
    requestType,
    section: "app",
  };
}

function attemptHeaders(attempt, existing) {
  const headers = new Headers(existing);
  headers.set("X-Operation-Id", attempt.operationId);
  headers.set("X-Attempt-Id", attempt.attemptId);
  headers.set("X-Client-Release", RELEASE);
  headers.set("X-Client-Request", attempt.requestType);
  headers.set("X-Client-Section", attempt.section);
  return headers;
}

function readNetwork(request, attempt) {
  // A no-cors request cannot carry non-safelisted headers. Keep its browser
  // semantics, especially for image assets. Never rewrite a URL or token.
  if (!attempt || request.mode === "no-cors") return fetch(request);
  return fetch(request, {
    headers: attemptHeaders(attempt, request.headers),
    mode: "same-origin",
  });
}

// A failed navigation can occur before a page exists. Keep only bounded
// facts under a random key until a page confirms the collector's 204.
async function pendingKeys(cache) {
  return (await cache.keys()).filter(
    (key) =>
      key.url.startsWith(PENDING_PREFIX) &&
      incidentId.test(key.url.slice(PENDING_PREFIX.length)),
  );
}

async function drainIncidents(client) {
  try {
    const cache = await caches.open(META_CACHE);
    for (const key of await pendingKeys(cache)) {
      const row = await (await cache.match(key))?.json();
      if (!row || Date.now() - row.queuedAt > 86400000) await cache.delete(key);
      else client.postMessage({ type: "JANOSIK_DIAGNOSTIC", row });
    }
  } catch {
    // Recovery must also work in private windows without CacheStorage.
  }
}

// A batch of failed assets can arrive concurrently. Serialize eviction so
// the private metadata cache always stays bounded to 16 pending entries.
let storing = Promise.resolve();
function storeIncident(row) {
  storing = storing.then(async () => {
    try {
      const cache = await caches.open(META_CACHE);
      const old = await pendingKeys(cache);
      for (const key of old.slice(0, Math.max(0, old.length - 15)))
        await cache.delete(key);
      await cache.put(
        PENDING_PREFIX + row.requestId,
        new Response(JSON.stringify(row)),
      );
    } catch {
      // A live page can still queue the incident when storage is full.
    }
  });
  return storing;
}

function rememberInterruption(event, attempt, cached) {
  if (!attempt) return;
  const row = {
    ...attempt,
    event: "browser.network",
    release: RELEASE,
    queuedAt: Date.now(),
    requestId: "web_" + self.crypto.randomUUID(),
    result: cached
      ? "cached"
      : event.request.signal?.aborted
        ? "cancelled"
        : self.navigator?.onLine === false
          ? "offline"
          : "no_response",
  };
  event.waitUntil(
    (async () => {
      await storeIncident(row);
      const id = event.resultingClientId || event.clientId;
      if (id) {
        try {
          const client = await self.clients.get(id);
          client?.postMessage({ type: "JANOSIK_DIAGNOSTIC", row });
        } catch {
          // A navigation can close the receiving tab before this resolves.
        }
      }
    })(),
  );
}

/** The cache name the currently active deploy recorded (TASK-156). */
function readActiveVersion() {
  return caches
    .open(META_CACHE)
    .then((cache) => cache.match(ACTIVE_KEY))
    .then((response) => (response ? response.text() : null))
    .catch(() => null);
}

function markActiveVersion() {
  return caches
    .open(META_CACHE)
    .then((cache) => cache.put(ACTIVE_KEY, new Response(CACHE_VERSION)));
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([readActiveVersion(), caches.keys()])
      .then(([active, keys]) => {
        const stale = keys.filter(
          (key) =>
            key !== META_CACHE &&
            key.startsWith(CACHE_PREFIX) &&
            key !== CACHE_VERSION,
        );
        // Keep the cache that belonged to the previously *active* deploy
        // (TASK-156): the alphabetical/cache-key order used to let an
        // unactivated worker's cache evict the chunks an open old tab needs.
        const keep = new Set(
          active !== null && stale.includes(active)
            ? [active]
            : stale.slice(-1),
        );
        return Promise.all(
          stale
            .filter((key) => !keep.has(key))
            .map((key) => caches.delete(key)),
        );
      })
      .then(() => markActiveVersion())
      .then(() => self.clients.claim()),
  );
});

/**
 * May this response be served (and cached) for the request? For
 * `/assets/*` the answer must be a real build artifact: a half-deployed
 * server (or a proxy) answers a missing lazy chunk with the SPA's
 * `index.html` and status 200, and a worker from before TASK-156 may
 * already have pinned such an answer in a kept cache. Serving — or
 * caching — HTML as JavaScript crashes the tab with a SyntaxError, so
 * both the fresh answer and every cached hit must carry a plausible,
 * non-HTML Content-Type (a missing header is refused too, TASK-156
 * review). Manifest/icons keep the plain cache-first behaviour.
 */
function isUsableAsset(request, response) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(BASE + "assets/")) return true;
  const type = (response.headers?.get?.("Content-Type") ?? "").toLowerCase();
  return type !== "" && !type.includes("text/html");
}

/** Static shell asset from this deploy or the kept previous one. */
function matchShellAsset(request) {
  return caches.open(CACHE_VERSION).then((cache) =>
    cache.match(request).then((cached) => {
      // A poisoned entry (HTML cached as an asset by a pre-TASK-156
      // worker) is not a hit: fall through instead of serving it.
      if (cached && isUsableAsset(request, cached)) return cached;
      // Previous deploy's cache is only a fallback for content-hashed build
      // output (TASK-156): serving an old manifest/icons while online would
      // pin the old icon set forever.
      const url = new URL(request.url);
      if (!url.pathname.startsWith(BASE + "assets/")) return null;
      return caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter(
                (key) =>
                  key !== META_CACHE &&
                  key.startsWith(CACHE_PREFIX) &&
                  key !== CACHE_VERSION,
              )
              .map((key) =>
                caches.open(key).then((older) => older.match(request)),
              ),
          ),
        )
        .then(
          (hits) =>
            hits.find(
              (hit) => hit !== undefined && isUsableAsset(request, hit),
            ) ?? null,
        );
    }),
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isApiOrStream(request, url)) return;

  if (request.mode === "navigate") {
    const attempt = startAttempt("document");
    event.respondWith(
      readNetwork(request, attempt)
        .then((response) => {
          // An error page must not become the cached app shell.
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(CACHE_VERSION)
                .then((cache) => cache.put(APP_SHELL_URL, copy)),
            );
          }
          return response;
        })
        .catch(() =>
          caches
            .open(CACHE_VERSION)
            .then((cache) => cache.match(APP_SHELL_URL))
            .catch(() => undefined)
            .then((cached) => {
              rememberInterruption(event, attempt, Boolean(cached));
              return cached || offlineNavigation(request, url);
            }),
        ),
    );
    return;
  }

  if (!isStaticShellAsset(url)) return;

  event.respondWith(
    caches.open(CACHE_VERSION).then((cache) =>
      matchShellAsset(request).then((cached) => {
        if (cached) return cached;
        const attempt = startAttempt("asset");
        return readNetwork(request, attempt)
          .then((response) => {
            if (!response.ok) return response;
            // A 200 answer that is (or may be) the SPA's HTML must not be
            // served or cached as JavaScript — refuse it instead of
            // pinning it (TASK-156): a missing Content-Type is just as
            // untrustworthy as an explicit text/html one.
            if (!isUsableAsset(request, response)) {
              return offlineResponse();
            }
            event.waitUntil(cache.put(request, response.clone()));
            return response;
          })
          .catch(() => {
            rememberInterruption(event, attempt, false);
            return offlineResponse();
          });
      }),
    ),
  );
});
