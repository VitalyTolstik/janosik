// Local, opt-in measurement. The test process and the collector never touch
// existing journal files. Use the same dedicated database as the backend tests.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { JournalStore } from "../log-journal/store.mjs";
import { createJournalAuthorization } from "../log-journal/auth.mjs";
import { createJournalServer } from "../log-journal/server.mjs";

const url = new URL(process.env.TEST_DATABASE_URL || "http://localhost/");
if (
  !["postgresql:", "postgres:"].includes(url.protocol) ||
  !["localhost", "127.0.0.1"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw Error("Set TEST_DATABASE_URL to a disposable local *_test database.");
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "janosik-ep16-"));
const store = new JournalStore(dir);
const mirrorId = crypto.randomUUID(),
  cardId = crypto.randomUUID(),
  boardId = crypto.randomUUID();
store.append([
  {
    source: "mcp",
    level: "info",
    event: "upstream_response",
    status: 200,
    context: { boardId, cardId, stage: "api", transport: "http", mode: "read" },
    requestId: mirrorId,
  },
]);
const append = store.append.bind(store);
let lost = false;
store.append = (items, ...args) => {
  if (items.some((item) => item.eventId)) {
    if (existsSync(join(dir, "down"))) throw Error("test outage");
    if (!lost && existsSync(join(dir, "ack"))) {
      append(items, ...args);
      lost = true;
      writeFileSync(join(dir, "lost"), "1");
      throw Error("test lost acknowledgement");
    }
  }
  return append(items, ...args);
};
const files = Object.fromEntries(
  ["write", "mcp", "read", "manage"].map((role) => [role, join(dir, role)]),
);
const server = createJournalServer(store, {
  authorize: createJournalAuthorization(files),
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
try {
  const env = {
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: url.href,
    EP16_LOAD_DIR: dir,
    EP16_MIRROR_ID: mirrorId,
    EP16_MIRROR_CARD: cardId,
    JANOSIK_JOURNAL_URL: "http://127.0.0.1:" + server.address().port,
  };
  for (const role of ["READ", "WRITE", "MANAGE"])
    env["JANOSIK_JOURNAL_" + role + "_TOKEN_FILE"] = files[role.toLowerCase()];
  const child = spawn(
    process.execPath,
    [
      join(root, "node_modules/jest/bin/jest.js"),
      "--selectProjects",
      "e2e",
      "--runInBand",
      "journal-load.e2e-spec",
    ],
    { env, cwd: join(root, "backend"), stdio: "inherit" },
  );
  process.exitCode = await new Promise((r) =>
    child.once("exit", (code) => r(code ?? 1)),
  );
  if (process.exitCode === 0) {
    const report = JSON.parse(readFileSync(join(dir, "metrics"), "utf8"));
    const missing = report.ids.filter(
      (id) =>
        store
          .list({ requestId: id })
          .records.filter((row) => row.requestId === id).length !== 1,
    );
    if (missing.length || !lost)
      throw Error("Incomplete delivery or duplicates: " + missing.length);
    report.unique = report.ids.length;
    delete report.ids;
    report.storage = store.list({}).storage.usedBytes;
    report.detailBytesPerRequest = Math.round(report.storage / report.unique);
    report.daysAtOneRequestPerSecond = +(
      (1000 * 1024 * 1024) /
      report.detailBytesPerRequest /
      86400
    ).toFixed(2);
    console.log("EP16_METRICS " + JSON.stringify(report));
  }
} finally {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
}
