import { afterEach, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { JournalPage as Page } from "@janosik/shared";
import { I18nProvider } from "@/i18n";
import { adminApi } from "./admin-client";
import { JournalPage } from "./JournalPage";

const page: Page = {
  records: [
    {
      id: "0008:6",
      time: Date.UTC(2026, 11, 11),
      level: "info",
      source: "mcp",
      event: "janosik_move_card",
      status: 409,
      requestId: "mcp-call",
      upstreamRequestId: "api-request",
    },
  ],
  nextCursor: null,
  rejected: 0,
  storage: {
    files: [],
    usedBytes: 0,
    maxBytes: 1_048_576_000,
    maxFiles: 10,
    oldestAt: null,
    latestAt: null,
    rotatedAt: null,
  },
};

afterEach(() => vi.restoreAllMocks());

it("finds related API records independently of the browse filters and restores the filters on return", async () => {
  const request = vi.spyOn(adminApi, "getJournal").mockResolvedValue(page);
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );

  const events = await screen.findByRole("region", { name: "Events" });
  await within(events).findByText("HTTP 409");
  const source = within(events).getByRole("combobox", { name: "Source" });
  await user.selectOptions(source, "mcp");
  const event = await within(events).findByText("Move card");
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: "mcp" }),
  );

  await user.click(event);
  await user.click(
    within(events).getByRole("button", { name: "Find related records" }),
  );
  const matches = await screen.findByRole("region", {
    name: "Support code results",
  });
  await within(matches).findByText("HTTP 409");
  expect(request).toHaveBeenLastCalledWith({ requestId: "api-request" });
  expect(
    within(matches).queryByRole("combobox", { name: "Source" }),
  ).not.toBeInTheDocument();

  await user.click(
    within(matches).getByRole("button", { name: "Back to events" }),
  );
  const restored = await screen.findByRole("region", { name: "Events" });
  expect(
    within(restored).getByRole("combobox", { name: "Source" }),
  ).toHaveValue("mcp");
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: "mcp" }),
  );
});

it("rejects malformed or oversized support codes locally without dropping the visible journal", async () => {
  const request = vi.spyOn(adminApi, "getJournal").mockResolvedValue(page);
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  await screen.findByText("HTTP 409");
  const input = screen.getByRole("textbox", { name: "Support code" });
  await user.type(input, "r".repeat(129));
  await user.click(screen.getByRole("button", { name: "Search" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Enter a valid support code.",
  );
  expect(screen.getByText("HTTP 409")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(1);
});

it("copies a single safe diagnostic and searches a bounded time window with the same cursor", async () => {
  const request = vi
    .spyOn(adminApi, "getJournal")
    .mockResolvedValue({ ...page, nextCursor: "0008:6" });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  await user.click(await screen.findByText("Move card"));
  await user.click(screen.getByRole("button", { name: "Copy diagnostics" }));
  expect(await navigator.clipboard.readText()).toContain("HTTP 409");
  expect(await navigator.clipboard.readText()).toContain(
    "upstreamRequestId: api-request",
  );
  expect(await navigator.clipboard.readText()).not.toContain("0008:6");
  await user.click(
    screen.getByRole("button", { name: "Events around this time" }),
  );
  const time = page.records[0].time;
  await screen.findByText("HTTP 409");
  expect(screen.getByRole("combobox", { name: "Period" })).toHaveValue(
    "custom",
  );
  const bounds = {
    since: String(time - 300_000),
    until: String(time + 300_000),
  };
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining(bounds));
  request.mockResolvedValueOnce({ ...page, records: [] });
  await user.click(screen.getByRole("button", { name: "Load older records" }));
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...bounds, cursor: "0008:6" }),
  );
});
