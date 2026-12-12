import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { JournalRecord, JournalPage } from "@janosik/shared";
import manifest from "./journal-manifest.json";

export { manifest };

export async function collector() {
  const child = fork(
    resolve(process.cwd(), "../scripts/ci/journal-collector.mjs"),
    [],
    {
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  const exited = once(child, "exit");
  const [message] = await Promise.race([
    once(child, "message"),
    exited.then(() => {
      throw new Error("Collector exited early");
    }),
  ]);
  const { url, files } = message as {
    url: string;
    files: Record<"read" | "write" | "manage" | "mcp", string>;
  };
  const headers = (role: keyof typeof files) => ({
    Authorization: "Bearer " + readFileSync(files[role], "utf8").trim(),
  });
  return {
    url,
    files,
    headers,
    async proxy(packet: string) {
      const read = once(child, "message");
      child.send(packet);
      await read;
    },
    async records(
      requestId: string,
      related = false,
    ): Promise<JournalRecord[]> {
      const response = await fetch(
        url + "/records?requestId=" + encodeURIComponent(requestId),
        { headers: headers("read") },
      );
      if (!response.ok) throw new Error("Cannot read journal fixture");
      const page = (await response.json()) as JournalPage;
      return related
        ? page.records
        : page.records.filter((record) => record.requestId === requestId);
    },
    async stop() {
      if (child.connected) child.disconnect();
      await exited;
    },
  };
}

const topLevel = new Set(
  "source event level requestId upstreamRequestId status durationMs release schema commandId runId eventId deliveryId time occurredAt code id context".split(
    " ",
  ),
);
const contextFields = new Set(manifest.context);
const primitive = (v: unknown) =>
  ["number", "boolean", "string", "undefined"].includes(typeof v);
function approvedContext(key: string, value: unknown) {
  if (!contextFields.has(key)) return false;
  if (key === "changedFields")
    return (
      Array.isArray(value) &&
      value.every((v) => manifest.changedFields.includes(v))
    );
  if (key !== "cardLookup") return primitive(value);
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    Object.keys(item).every(
      (field) =>
        field === "reason" ||
        (field === "id" &&
          item.reason === "id_not_found" &&
          typeof item.id === "string" &&
          /^(?:c[a-z0-9]{24}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(
            item.id,
          )) ||
        (field === "key" &&
          (item.reason === "key_as_id" || item.reason === "key_not_found") &&
          typeof item.key === "string" &&
          /^[A-Z0-9]{1,12}-[1-9][0-9]{0,15}$/.test(item.key)),
    ) &&
    ["key_as_id", "key_not_found", "id_not_found", "invalid_key"].includes(
      String(item.reason),
    ) &&
    typeof item.reason === "string"
  );
}
const secret = /jnk_|private-probe|@example\.test|bearer |https?:\/\//i;

/** A separate oracle from the publisher and the collector. Keep failure output
 * to public contract keys. No input, response data or IDs in CI artifacts. */
export class JournalAudit {
  readonly gaps = new Set<string>();
  readonly checked = new Set<string>();
  check(key: string, ok: unknown, reason: string) {
    this.checked.add(key);
    if (!ok) this.gaps.add(key + " / " + reason);
  }
  registry(
    kind: string,
    expected: readonly string[],
    actual: readonly string[],
  ) {
    const known = new Set(expected);
    const found = new Set<string>();
    for (const entry of actual) {
      this.check(
        kind + " " + entry,
        known.has(entry),
        "unreviewed registration",
      );
      this.check(
        kind + " " + entry,
        !found.has(entry),
        "duplicate registration",
      );
      found.add(entry);
    }
    for (const entry of known)
      this.check(kind + " " + entry, found.has(entry), "missing registration");
  }
  record(key: string, rows: JournalRecord[], expected: Partial<JournalRecord>) {
    this.check(
      key,
      rows.length === 1,
      rows.length ? "duplicate terminal event" : "not stored",
    );
    for (const row of rows) {
      this.check(
        key,
        !!row.id && !!row.requestId && Number.isSafeInteger(row.time),
        "missing identity",
      );
      this.check(key, !secret.test(JSON.stringify(row)), "unsafe field value");
      this.check(
        key,
        Object.entries(row).every(
          ([k, v]) => topLevel.has(k) && (k === "context" || primitive(v)),
        ),
        "unapproved record field",
      );
      this.check(
        key,
        Object.entries(row.context ?? {}).every(([k, v]) =>
          approvedContext(k, v),
        ),
        "unapproved context field",
      );
      for (const [field, value] of Object.entries(expected)) {
        if (field === "context") continue;
        this.check(
          key,
          row[field as keyof JournalRecord] === value,
          "wrong " + field,
        );
      }
      for (const [field, value] of Object.entries(expected.context ?? {})) {
        this.check(
          key,
          // Fetch and Jest can return arrays from different realms.
          JSON.stringify(row.context?.[field as keyof typeof row.context]) ===
            JSON.stringify(value),
          "wrong context." + field,
        );
      }
    }
  }
  finish(suite: string) {
    const summary = {
      suite,
      checked: [...this.checked].sort(),
      gaps: [...this.gaps].sort(),
    };
    const dir = process.env.JOURNAL_COVERAGE_DIR;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        resolve(dir, suite + ".json"),
        JSON.stringify(summary, null, 2) + "\n",
      );
    }
    if (this.gaps.size)
      throw new Error("Journal coverage gaps\n" + summary.gaps.join("\n"));
  }
}
