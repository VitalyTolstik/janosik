import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { proxyEvents, proxyRecord } from "./proxy.mjs";
import { createJournalAuthorization } from "./auth.mjs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import {
  isHistoryCheckpoint,
  isRetentionSize,
  JournalStore,
  parseQuery,
} from "./store.mjs";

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
  if (typeof authorize !== "function")
    throw new Error("Journal authorization is required");
  let readers = 0;
  let rejected = 0;
  // A retried partial batch can follow a lost response. Keep only a bounded
  // window of failed publisher IDs, never the rejected payload.
  const rejectedIds = new Set();
  function noteRejected(row, origin) {
    const id = row?.transportId ?? row?.eventId ?? row?.lossId;
    if (
      typeof id === "string" &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
    ) {
      const key = origin + ":" + id;
      if (rejectedIds.has(key)) return;
      rejectedIds.add(key);
      if (rejectedIds.size > 4096)
        rejectedIds.delete(rejectedIds.values().next().value);
    }
    rejected++;
  }
  let proxyDuplicates = 0;
  let proxyDropped = 0;
  const hasProxy = !!proxyHost;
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
  /** Write directly to SQLite. Sending another HTTP batch here would recurse. */
  function observe(req, res, gateway = false) {
    const started = Date.now();
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    let event = gateway ? "journal.gateway" : "journal.unknown";
    let recorded = false;
    let batchSize, count, publisher;
    function finish(disconnected) {
      if (recorded) return;
      recorded = true;
      const status = res.headersSent ? res.statusCode : undefined;
      const partial = count !== undefined && count !== batchSize;
      const record = {
        event,
        requestId,
        source: "api",
        status,
        context: {
          response: disconnected ? "disconnected" : "complete",
          batchSize,
          count,
          publisher,
        },
        level:
          status >= 500
            ? "error"
            : status >= 400 || disconnected || partial
              ? "warn"
              : "debug",
        durationMs: Math.max(0, Date.now() - started),
        ...(disconnected
          ? { code: "client_disconnected" }
          : partial
            ? { code: "journal_partial" }
            : {}),
      };
      try {
        store.append([record]);
        noteFault("receipt", false);
      } catch {
        noteFault("receipt", true);
        console.error(
          JSON.stringify({ ...record, code: "journal_operation_failed" }),
        );
      }
    }
    res.once("finish", () => finish(false));
    res.once("close", () => finish(!res.writableFinished));
    return {
      mark(name) {
        event = name;
      },
      accept(records, origin) {
        publisher =
          origin === "mcp" ? "mcp" : origin === "write" ? "api" : undefined;
        batchSize = records.length;
        const rejectedIndices = [];
        count = store.append(records, requestId, rejectedIndices);
        return {
          accepted: count,
          ...(rejectedIndices.length ? { rejectedIndices } : {}),
        };
      },
    };
  }
  function receiveProxy(record, countDuplicate = true) {
    if (!record) {
      rejected++;
      proxyDropped++;
      return 400;
    }
    try {
      if (!store.appendProxy(record)) {
        if (countDuplicate) proxyDuplicates++;
      } else noteFault("write", false);
      return 200;
    } catch {
      noteFault("write", true);
      rejected++;
      proxyDropped++;
      return 503;
    }
  }

  function recordGateway(url, res) {
    const record = proxyRecord({
      requestId: url.searchParams.get("id"),
      status: Number(url.searchParams.get("status")),
      asset: url.searchParams.get("asset") === "1",
    });
    const status = receiveProxy(record);
    if (status === 200) json(res, status, { ok: true });
    else
      json(res, status, {
        code: status === 400 ? "invalid_proxy_event" : "journal_unavailable",
      });
  }
  const server = createServer(
    { headersTimeout: 2500, requestTimeout: 2500 },
    (req, res) => {
      const receipt = observe(req, res);
      let url;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        json(res, 400, { code: "invalid_journal_url" });
        return;
      }
      const isHistory = req.method === "GET" && url.pathname === "/history";
      const isRead =
        req.method === "GET" && (url.pathname === "/records" || isHistory);
      const isWrite = req.method === "POST" && url.pathname === "/records";
      const isManage = req.method === "PUT" && url.pathname === "/retention";
      if (isRead) receipt.mark("journal.read");
      if (isWrite) receipt.mark("journal.ingest");
      if (isManage) receipt.mark("journal.retention");
      if (req.method === "GET" && url.pathname === "/health")
        receipt.mark("journal.health");
      const publisher = isWrite
        ? authorize(req, "write")
          ? "write"
          : authorize(req, "mcp")
            ? "mcp"
            : undefined
        : undefined;
      if (
        (isRead && !authorize(req, "read")) ||
        (isWrite && !publisher) ||
        (isManage && !authorize(req, "manage"))
      ) {
        json(res, 403, { code: "journal_access_denied" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/health") {
        json(res, faults.size ? 503 : 200, { ok: faults.size === 0 });
      } else if (isHistory) {
        const checkpoint = url.searchParams.get("after");
        const since = url.searchParams.get("since") ?? "0";
        if (!isHistoryCheckpoint(checkpoint) || !/^\d{1,15}$/.test(since)) {
          json(res, 400, { code: "invalid_journal_query" });
          return;
        }
        try {
          const data = store.history(checkpoint, Number(since));
          noteFault("read", false);
          json(res, 200, data);
        } catch {
          noteFault("read", true);
          json(res, 503, { code: "journal_unavailable" });
        }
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
                  ...(proxyDuplicates ? { proxyDuplicates } : {}),
                  ...(proxyDropped
                    ? {
                        transportDropped: {
                          ...page.transportDropped,
                          proxy: proxyDropped,
                        },
                      }
                    : {}),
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
              (records.expectedRevision !== undefined &&
                (typeof records.expectedRevision !== "string" ||
                  !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
                    records.expectedRevision,
                  ))) ||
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
          const permitted = (item) =>
            publisher === "mcp"
              ? item?.source === "mcp"
              : item?.source === "api" || item?.source === "browser";
          if (
            !Array.isArray(records) ||
            records.length > MAX_BATCH ||
            records.length === 0 ||
            !records.some(permitted)
          ) {
            json(res, 400, { code: "invalid_journal_batch" });
            return;
          }
          try {
            const result = receipt.accept(
              records.map((item) => (permitted(item) ? item : null)),
              publisher,
            );
            noteFault("write", false);
            for (const index of result.rejectedIndices ?? [])
              noteRejected(records[index], publisher);
            json(res, 200, result);
          } catch {
            noteFault("write", true);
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
          observe(req, res, true);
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
      bind(ingress, (ready) =>
        ingress.listen(proxyHttpPort, host, () => {
          server.emit("proxyListening", ingress.address());
          ready();
        }),
      );
    }
    if (proxyPort !== undefined) {
      const socket = createSocket("udp4");
      socket.on("message", (packet) => {
        const [gateway, ...attempts] = proxyEvents(packet);
        if (receiveProxy(gateway) === 200)
          for (const step of attempts) receiveProxy(step, false);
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
      const host = await resolveProxyHost(proxyHost);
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
    authorize = createJournalAuthorization(files);
  } catch {
    console.error(
      JSON.stringify({
        event: "journal_health",
        code: "journal_credentials_invalid",
      }),
    );
    process.exit(1);
  }
  try {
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
