import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { proxyRecord } from "./proxy.mjs";
import { createJournalAuthorization } from "./auth.mjs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { isRetentionSize, JournalStore, parseQuery } from "./store.mjs";

const MAX_BODY_BYTES = 24 * 1024;
const MAX_BATCH = 32;
const MAX_READERS = 8;

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export function createJournalServer(
  store,
  {
    proxyPort,
    proxyHost,
    proxyHttpPort,
    authorize,
    resolveProxyHost = async (name) =>
      (await lookup(name, { family: 4 })).address,
  } = {},
) {
  let readers = 0;
  let rejected = 0;
  const hasProxy = proxyHost || (proxyPort !== undefined && !authorize);
  const faults = new Set(hasProxy ? ["proxy_starting"] : []);
  function noteFault(operation, failed) {
    if (failed === faults.has(operation)) return;
    if (failed) faults.add(operation);
    else faults.delete(operation);
    console[failed ? "error" : "info"](
      JSON.stringify({
        event: "journal_health",
        code: failed ? "journal_operation_failed" : "journal_recovered",
        operation,
      }),
    );
  }
  function recordGateway(url, res) {
    const record = proxyRecord({
      requestId: url.searchParams.get("id"),
      status: Number(url.searchParams.get("status")),
      asset: url.searchParams.get("asset") === "1",
    });
    if (!record) {
      json(res, 400, { code: "invalid_proxy_event" });
      return;
    }
    try {
      store.append([record]);
      noteFault("write", false);
      json(res, 200, { ok: true });
    } catch {
      noteFault("write", true);
      rejected++;
      json(res, 503, { code: "journal_unavailable" });
    }
  }
  const server = createServer(
    { headersTimeout: 2500, requestTimeout: 2500 },
    (req, res) => {
      let url;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        json(res, 400, { code: "invalid_journal_url" });
        return;
      }
      const isRead = req.method === "GET" && url.pathname === "/records";
      const isWrite = req.method === "POST" && url.pathname === "/records";
      const isManage = req.method === "PUT" && url.pathname === "/retention";
      const publisher =
        isWrite && authorize
          ? authorize(req, "write")
            ? "write"
            : authorize(req, "mcp")
              ? "mcp"
              : undefined
          : undefined;
      if (
        authorize &&
        ((isRead && !authorize(req, "read")) ||
          (isWrite && !publisher) ||
          (isManage && !authorize(req, "manage")))
      ) {
        json(res, 403, { code: "journal_access_denied" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/health") {
        json(res, faults.size ? 503 : 200, { ok: faults.size === 0 });
      } else if (
        !authorize &&
        req.method === "GET" &&
        url.pathname === "/proxy-gateway"
      ) {
        recordGateway(url, res);
      } else if (req.method === "GET" && url.pathname === "/records") {
        const query = parseQuery(url.searchParams);
        if (!query) {
          json(res, 400, { code: "invalid_journal_query" });
          return;
        }
        try {
          const page = store.list(query);
          noteFault("read", false);
          json(
            res,
            200,
            query.owner !== undefined
              ? page
              : {
                  ...page,
                  rejected,
                  ...(faults.size ? { faults: [...faults] } : {}),
                },
          );
        } catch {
          noteFault("read", true);
          json(res, 503, { code: "journal_unavailable" });
        }
      } else if (
        (req.method === "POST" && url.pathname === "/records") ||
        (req.method === "PUT" && url.pathname === "/retention")
      ) {
        if (readers >= MAX_READERS) {
          rejected++;
          json(res, 503, { code: "journal_busy" });
          return;
        }
        readers++;
        let size = 0;
        const chunks = [];
        const deadline = setTimeout(() => req.destroy(), 2500);
        req.on("close", () => {
          clearTimeout(deadline);
          readers--;
        });
        req.on("error", () => {});
        req.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            rejected++;
            json(res, 413, { code: "journal_batch_too_large" });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          let records;
          try {
            records = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            json(res, 400, { code: "invalid_journal_batch" });
            return;
          }
          if (url.pathname === "/retention") {
            if (
              !isRetentionSize(records?.segmentMiB) ||
              !isRetentionSize(records.expectedSegmentMiB) ||
              (records.operationId !== undefined &&
                (typeof records.operationId !== "string" ||
                  !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
                    records.operationId,
                  )))
            ) {
              json(res, 400, { code: "invalid_journal_retention" });
              return;
            }
            try {
              if (!store.applyRetention(records)) {
                json(res, 409, { code: "journal_retention_changed" });
                return;
              }
              noteFault("retention", false);
              json(res, 200, { ok: true });
            } catch {
              noteFault("retention", true);
              json(res, 503, { code: "journal_unavailable" });
            }
            return;
          }
          if (
            !Array.isArray(records) ||
            records.length > MAX_BATCH ||
            records.length === 0 ||
            (publisher === "mcp" &&
              records.some((item) => item?.source !== "mcp")) ||
            (publisher === "write" &&
              records.some(
                (item) => item?.source !== "api" && item?.source !== "browser",
              ))
          ) {
            json(res, 400, { code: "invalid_journal_batch" });
            return;
          }
          try {
            const accepted = store.append(records);
            noteFault("write", false);
            rejected += records.length - accepted;
            json(res, 200, { accepted });
          } catch {
            noteFault("write", true);
            rejected += records.length;
            json(res, 503, { code: "journal_unavailable" });
          }
        });
      } else {
        json(res, 404, { code: "not_found" });
      }
    },
  );
  server.maxConnections = 32;
  let closeProxy;
  async function listenForProxy(host) {
    const bindings = [];
    const closers = [];
    let ready = false;
    closeProxy = () => {
      ready = false;
      for (const close of closers) close();
      closeProxy = undefined;
    };
    function bind(listener, start) {
      bindings.push(
        new Promise((resolve, reject) => {
          listener.on("error", (error) => {
            reject(error);
            if (ready) proxyUnavailable();
          });
          start(resolve);
        }),
      );
    }
    if (proxyHttpPort !== undefined) {
      const ingress = createServer(
        { headersTimeout: 2500, requestTimeout: 2500 },
        (req, res) => {
          let url;
          try {
            url = new URL(req.url ?? "/", "http://localhost");
          } catch {
            json(res, 400, { code: "invalid_journal_url" });
            return;
          }
          if (req.method === "GET" && url.pathname === "/proxy-gateway") {
            recordGateway(url, res);
          } else {
            json(res, 404, { code: "not_found" });
          }
        },
      );
      ingress.maxConnections = 16;
      closers.push(() => ingress.close());
      bind(ingress, (ready) => ingress.listen(proxyHttpPort, host, ready));
    }
    if (proxyPort !== undefined) {
      const socket = createSocket("udp4");
      socket.on("message", (packet) => {
        if (packet.length > 1024) return;
        let event;
        try {
          event = JSON.parse(packet.toString("utf8"));
        } catch {
          return;
        }
        const record = proxyRecord({
          requestId: event?.response_id || event?.request_id,
          status: event?.status,
          asset: event?.asset === "1",
        });
        if (!record) return;
        try {
          store.append([record]);
          noteFault("write", false);
        } catch {
          noteFault("write", true);
          rejected++;
        }
      });
      closers.push(() => {
        try {
          socket.close();
        } catch (error) {
          if (error.code !== "ERR_SOCKET_DGRAM_NOT_RUNNING") throw error;
        }
      });
      bind(socket, (ready) => socket.bind(proxyPort, host, ready));
    }
    await Promise.all(bindings);
    ready = !closed;
  }

  let closed = false;
  let proxyRetry;
  function proxyUnavailable() {
    closeProxy?.();
    if (closed) return;
    faults.delete("proxy_starting");
    noteFault("proxy_address", true);
    proxyRetry = setTimeout(() => void resolveProxy(), 2000);
    proxyRetry.unref();
  }

  async function resolveProxy() {
    try {
      const host = proxyHost ? await resolveProxyHost(proxyHost) : "0.0.0.0";
      if (closed) return;
      await listenForProxy(host);
      if (closed) return;
      faults.delete("proxy_starting");
      noteFault("proxy_address", false);
    } catch {
      proxyUnavailable();
    }
  }

  if (hasProxy) {
    server.on("close", () => {
      closed = true;
      clearTimeout(proxyRetry);
      closeProxy?.();
    });
    void resolveProxy();
  }
  server.on("close", () => store.close());
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let store;
  let authorize;
  try {
    const files = Object.fromEntries(
      ["write", "mcp", "read", "manage"].map((role) => [
        role,
        process.env[`JANOSIK_JOURNAL_${role.toUpperCase()}_TOKEN_FILE`],
      ]),
    );
    if (Object.values(files).some(Boolean))
      authorize = createJournalAuthorization(files);
    store = new JournalStore(
      process.env.JANOSIK_JOURNAL_DIR ?? "/data/journal",
    );
  } catch {
    console.error(
      JSON.stringify({ event: "journal_health", code: "journal_open_failed" }),
    );
    process.exit(1);
  }
  const proxyHost = process.env.JANOSIK_JOURNAL_PROXY_HOST;
  const server = createJournalServer(store, {
    authorize,
    proxyHost,
    proxyHttpPort: proxyHost ? 4319 : undefined,
    proxyPort: process.env.JANOSIK_JOURNAL_PROXY_PORT
      ? Number(process.env.JANOSIK_JOURNAL_PROXY_PORT)
      : undefined,
  });
  server.listen(
    Number(process.env.PORT ?? 4318),
    process.env.HOST ?? "0.0.0.0",
  );
  process.on("SIGTERM", () => server.close());
  process.on("SIGINT", () => server.close());
}
