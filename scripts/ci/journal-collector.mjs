/** A per-suite, loopback-only collector using the production SQLite schema.
 * Forking avoids loading ESM and node:sqlite through Jest's TS transformer. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proxyEvents } from "../../log-journal/proxy.mjs";
import { JournalStore } from "../../log-journal/store.mjs";
import { createJournalAuthorization } from "../../log-journal/auth.mjs";
import { createJournalServer } from "../../log-journal/server.mjs";

if (!process.send) throw new Error("Run from the journal contract suite");
const dir = mkdtempSync(join(tmpdir(), "janosik-journal-ci-"));
const store = new JournalStore(dir);
const files = Object.fromEntries(
  ["write", "mcp", "read", "manage"].map((role) => [role, join(dir, role)]),
);
const server = createJournalServer(store, {
  authorize: createJournalAuthorization(files),
});
server.listen(0, "127.0.0.1", () =>
  process.send({ url: "http://127.0.0.1:" + server.address().port, files }),
);
// Only the datagram transport is bypassed. Use the live packet decoder
// and per-proxy deduplication, then query the records over the read API.
process.on("message", (packet) => {
  for (const event of proxyEvents(Buffer.from(packet)))
    store.appendProxy(event);
  process.send("received");
});
process.on("disconnect", () => {
  server.close(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  server.closeAllConnections();
});
