import { expect, it } from "vitest";
import type { JournalRecord } from "@janosik/shared";
import { adminMessage } from "../admin/admin-i18n";
import { actions, labels } from "../admin/journal-catalog";
import { journalDetails, journalRoute } from "../admin/journal-details";
import { journalDiagnosis } from "../admin/journal-diagnosis";

// Production UI builds have no scripts/ folder. CI always runs from a full
// checkout and checks the same reviewed manifest as the two publishers.
const [manifest] = Object.values(
  import.meta.glob<{
    routes: Record<string, string>;
    actions: string[];
    codes: string[];
    tools: string[];
    browser: string[];
    queues: string[];
  }>("../../../scripts/ci/journal-manifest.json", {
    eager: true,
    import: "default",
  }),
);

it.each(["ru", "en"] as const)(
  "shows reviewed operation, route and reason in %s",
  (lang) => {
    const check = (
      event: string,
      source: JournalRecord["source"] = "api",
      context?: JournalRecord["context"],
      code?: string,
    ) => {
      const record: JournalRecord = {
        id: "test",
        event,
        source,
        context,
        code,
        level: "warn",
        time: 0,
      };
      const info = journalDiagnosis(
        record,
        (k, p) => adminMessage(k, lang, p),
        lang,
      );
      expect.soft(info.event, event).not.toBe(labels("service", lang));
      expect.soft(info.event?.trim(), event).toBeTruthy();
      if (code) expect.soft(info.recognized, code).toBe(true);
      return journalDetails(record);
    };
    for (const [key, event] of Object.entries(manifest.routes)) {
      const [method, route] = key.split(" ");
      const safe = check(event, "api", { route, method });
      expect.soft(journalRoute(safe.record.context), key).toBe(key);
    }
    for (const tool of manifest.tools) {
      expect.soft(actions(tool.slice(8), lang), tool).toBeTruthy();
      check("tool." + tool, "mcp", { tool, stage: "sdk" });
    }
    for (const action of manifest.actions) check(action.toLowerCase());
    for (const event of manifest.browser) check(event, "browser");
    for (const queue of manifest.queues) check("queue." + queue);
    for (const code of manifest.codes)
      check("auth.login", "api", undefined, code);
    for (const event of ["proxy.gateway", "proxy.asset", "proxy.upstream"])
      check(event, "proxy");
    for (const event of [
      "frontend.static",
      "frontend.gateway",
      "outbound.http",
      "outbound.smtp",
      "journal.ingest",
      "journal.read",
      "journal.retention",
      "journal.health",
    ])
      check(event);
  },
);
