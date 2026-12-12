import { expect, it } from "vitest";
import {
  API_ERROR_CODES,
  BOARD_ACTION_TYPES,
  BROWSER_JOURNAL_EVENTS,
  JOURNAL_SOURCES,
  type JournalRecord,
} from "@janosik/shared";
import { adminMessage } from "./admin-i18n";
import { journalDiagnosis } from "./journal-diagnosis";
import { labels } from "./journal-catalog";

export function explain(
  partial: Partial<JournalRecord>,
  lang: "ru" | "en" = "en",
) {
  return journalDiagnosis(
    {
      id: "1:1",
      time: 1,
      source: "api",
      event: "boards.get",
      level: "warn",
      ...partial,
    },
    (key, params) => adminMessage(key, lang, params),
    lang,
  );
}
it("covers every public API error with a translated outcome and guidance", () => {
  for (const code of API_ERROR_CODES) {
    const en = explain({ code }),
      ru = explain({ code }, "ru");
    expect(en.recognized, code).toBe(true);
    expect(en.result, code).not.toEqual(ru.result);
    expect(en.hint, code).toBeTruthy();
    expect(en.hint, code).not.toEqual(labels("tip.unknown", "en"));
    expect(ru.hint, code).not.toEqual(en.hint);
  }
});
it("covers all board commands and all browser incidents", () => {
  for (const command of BOARD_ACTION_TYPES) {
    const event = command.toLowerCase();
    expect(explain({ event }).event, event).not.toEqual(
      labels("service", "en"),
    );
    expect(explain({ event }).event, event).not.toEqual(
      explain({ event }, "ru").event,
    );
  }
  for (const event of BROWSER_JOURNAL_EVENTS) {
    const en = explain({ source: "browser", event }),
      ru = explain({ source: "browser", event }, "ru");
    expect(en.event, event).not.toEqual(ru.event);
    expect(en.hint, event).not.toEqual(ru.hint);
    expect(ru.hint, event).not.toEqual(labels("tip.unknown", "ru"));
  }
});
it("does not claim that a 2xx proves success or that a 404 proves deletion", () => {
  expect([...JOURNAL_SOURCES].sort()).toEqual([
    "api",
    "browser",
    "mcp",
    "proxy",
  ]);
  for (const source of JOURNAL_SOURCES) {
    for (const level of ["debug", "info", "warn", "error"] as const) {
      for (const status of [
        undefined,
        200,
        304,
        401,
        404,
        409,
        413,
        429,
        500,
        502,
        503,
        504,
      ]) {
        const row = { source, level, status, event: "unrecognized.event" };
        const { result, hint } = explain(row);
        expect(result).toBeTruthy();
        if (level === "error" || level === "warn") {
          expect(hint).toBeTruthy();
          expect(result).not.toBe("Request completed");
        }
      }
    }
  }
  expect(explain({ status: 200, code: "transfer_failed" }).result).toBe(
    "Transfer failed",
  );
  expect(explain({ status: 304, level: "info" }).result).toBe("Not modified");
  expect(
    explain({ status: 200, level: "info", code: "new_outcome" }).result,
  ).toBe("Unrecognized result");
  expect(explain({ status: 404, event: "cards.get" }).why).toContain(
    "not recorded",
  );
  expect(
    explain({ status: 404, event: "cards.get", context: { operation: "byId" } })
      .event,
  ).toContain("by ID");
  expect(
    explain({
      source: "mcp",
      event: "tool.janosik_get_card",
      code: "tool_timeout",
    }).event,
  ).toBe("Load card");
});
it("distinguishes confirmed rejections, unknown results and a processing acknowledgement", () => {
  const context = { batchSize: 2 };
  const event = "commands.batch";
  expect(
    explain({ event, status: 409, code: "workflow_conflict", context }).why,
  ).toContain("rejected");
  expect(explain({ event, status: 500, context }).why).toContain("unconfirmed");
  expect(explain({ event, status: 200, level: "info", context }).why).toContain(
    "processed",
  );
  expect(
    explain({
      event: "boards.get",
      status: 429,
      context: { retryAfter: 30 },
    }).facts.map((pair) => pair[1]),
  ).toContain(30);
  expect(
    explain({ event: "browser.network", context: { section: "admin" } }).facts,
  ).toContainEqual(["Section", "Admin console"]);
});
