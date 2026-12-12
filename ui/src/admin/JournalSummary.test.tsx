import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { JournalRecord } from "@janosik/shared";
import { I18nProvider } from "@/i18n";
import { JournalSummary } from "./JournalSummary";

const operation: JournalRecord = {
  id: "2:1",
  level: "warn",
  event: "tool.janosik_add_comment",
  source: "mcp",
  time: 1,
};
const transport: JournalRecord = {
  id: "2:2",
  level: "info",
  event: "http_request",
  source: "mcp",
  time: 2,
  status: 200,
};
it.each([
  ["job_partial_failure", "Some steps failed"],
  ["tool_cancelled", "Tool call cancelled"],
  ["tool_rejected", "Tool call rejected"],
])("shows a %s separately from HTTP delivery", (code, result) => {
  render(
    <I18nProvider>
      <JournalSummary records={[transport, { ...operation, code }]} />
    </I18nProvider>,
  );
  expect(screen.getByText(new RegExp(result))).toBeVisible();
  expect(screen.getByText(/HTTP 200/)).toBeVisible();
  expect(screen.queryByText("Later operation confirmed")).toBeNull();
});
it("marks a later confirmation and does not turn a harmless warning into failure", () => {
  const { rerender } = render(
    <I18nProvider>
      <JournalSummary records={[transport, operation]} />
    </I18nProvider>,
  );
  expect(screen.queryByText("Issue in loaded records")).toBeNull();
  rerender(
    <I18nProvider>
      <JournalSummary
        records={[
          { ...operation, status: 404 },
          transport,
          {
            ...operation,
            time: 3,
            id: "2:3",
            level: "info",
            code: "tool_completed",
          },
        ]}
      />
    </I18nProvider>,
  );
  expect(screen.getByText(/Resource not found/)).toBeVisible();
  expect(screen.getByText("Later operation confirmed")).toBeVisible();
  expect(screen.getByText(/Tool completed/)).toBeVisible();
});
