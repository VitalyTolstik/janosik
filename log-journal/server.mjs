import { createSocket } from "node:dgram";
import { proxyRecord } from "./proxy.mjs";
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

export function createJournalServer(store, { proxyPort } = {}) {
  let readers = 0;
  let rejected = 0;
  const faults = new Set();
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
      if (req.method === "GET" && url.pathname === "/health") {
        json(res, faults.size ? 503 : 200, { ok: faults.size === 0 });
      } else if (req.method === "GET" && url.pathname === "/proxy-gateway") {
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
            query.owner !== undefined ? page : { ...page, rejected },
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
              !isRetentionSize(records.expectedSegmentMiB)
            ) {
              json(res, 400, { code: "invalid_journal_retention" });
              return;
            }
            if (store.maxBytes !== records.expectedSegmentMiB * 1024 ** 2) {
              json(res, 409, { code: "journal_retention_changed" });
              return;
            }
            try {
              store.setRetention(records.segmentMiB);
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
            records.length === 0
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
  if (proxyPort !== undefined) {
    const socket = createSocket("udp4");
    socket.on("error", () => noteFault("proxy_listener", true));
    socket.on("listening", () => noteFault("proxy_listener", false));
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
    socket.bind(proxyPort, "0.0.0.0");
    server.on("close", () => socket.close());
  }
  server.on("close", () => store.close());
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let store;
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
  const server = createJournalServer(store, {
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
