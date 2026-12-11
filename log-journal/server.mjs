import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { JournalStore, parseQuery } from "./store.mjs";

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

export function createJournalServer(store) {
  let readers = 0;
  let rejected = 0;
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
        json(res, 200, { ok: true });
      } else if (req.method === "GET" && url.pathname === "/records") {
        const query = parseQuery(url.searchParams);
        if (!query) {
          json(res, 400, { code: "invalid_journal_query" });
          return;
        }
        try {
          json(res, 200, { ...store.list(query), rejected });
        } catch {
          json(res, 503, { code: "journal_unavailable" });
        }
      } else if (req.method === "POST" && url.pathname === "/records") {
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
            rejected += records.length - accepted;
            json(res, 200, { accepted });
          } catch {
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
  server.on("close", () => store.close());
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const store = new JournalStore(
    process.env.JANOSIK_JOURNAL_DIR ?? "/data/journal",
  );
  const server = createJournalServer(store);
  server.listen(
    Number(process.env.PORT ?? 4318),
    process.env.HOST ?? "0.0.0.0",
  );
  process.on("SIGTERM", () => server.close());
  process.on("SIGINT", () => server.close());
}
