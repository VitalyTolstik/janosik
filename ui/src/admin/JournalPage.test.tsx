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
  expect(within(restored).getByText("Move card")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(3);
  await vi.waitFor(() =>
    expect(document.activeElement?.textContent).toContain("Move card"),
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

it("opens a card diagnosis on lookup and copies the explanation and safe context", async () => {
  const record = {
    ...page.records[0],
    source: "api" as const,
    level: "warn" as const,
    event: "cards.get",
    requestId: "req-card",
    upstreamRequestId: undefined,
    status: 404,
    code: "not_found",
    context: {
      cardLookup: { reason: "key_as_id" as const, key: "JC-129" },
      boardId: "cmwtwyksb000didww4jj2t3pm",
      actor: "agent" as const,
    },
  };
  const request = vi
    .spyOn(adminApi, "getJournal")
    .mockResolvedValue({ ...page, records: [record] });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  await user.type(
    await screen.findByRole("textbox", { name: "Support code" }),
    "req-card",
  );
  await user.click(screen.getByRole("button", { name: "Search" }));
  const why = await screen.findByText(/The server looked up an internal ID/);
  expect(why.closest("details")?.open).toBe(true);
  expect(request).toHaveBeenLastCalledWith({ requestId: "req-card" });
  expect(screen.getByText("Key sent as ID")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Copy diagnostics" }));
  const copy = await navigator.clipboard.readText();
  expect(copy).toContain("JC-129");
  expect(copy).toContain("janosik_search_cards");
  expect(copy).toContain("req-card");
});

it("supports an explicit run lookup, distinguishes retries and keeps nearby records separate", async () => {
  const records = ["job_completed", "job_retry", "job_started"].map(
    (code, i) => ({
      ...page.records[0],
      source: "api" as const,
      event: "queue.exports",
      time: 1000 - i,
      code,
      id: "1:" + i,
      runId: "0123456789abcdef",
      status: undefined,
    }),
  );
  const request = vi
    .spyOn(adminApi, "getJournal")
    .mockResolvedValue({ ...page, records });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  await user.click((await screen.findAllByText("Data export job"))[0]);
  const openRow = screen.getByText("Completed").closest("details")!;
  expect(openRow.open).toBe(true);
  await user.click(
    within(openRow).getByRole("button", { name: "Find by run ID" }),
  );
  expect(await screen.findByText("Retry events")).toBeVisible();
  expect(request).toHaveBeenLastCalledWith({
    requestId: "0123456789abcdef",
    match: "runId",
  });
  expect(screen.getByText(/Matching IDs alone/)).toBeVisible();
});
it("recovers from a journal outage and resets a rejected cursor without losing prior results", async () => {
  const api = vi
    .spyOn(adminApi, "getJournal")
    .mockRejectedValueOnce(new Error("not for display"))
    .mockResolvedValueOnce({ ...page, nextCursor: "0008:6" })
    .mockRejectedValueOnce(Object.assign(new Error("broken"), { status: 400 }))
    .mockResolvedValue(page);
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The log service is unavailable",
  );
  expect(screen.queryByText("not for display")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await user.click(
    await screen.findByRole("button", { name: "Load older records" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This page expired",
  );
  expect(screen.getByText("HTTP 409")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await vi.waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(api.mock.calls.at(-1)?.[0]).not.toHaveProperty("cursor");
});

it("shows only explicitly linked API steps, gives access to the board, and explains an incomplete chain", async () => {
  const boardId = "cmwtwyksb000didww4jj2t3pm";
  const linked = {
    ...page.records[0],
    id: "2:1",
    source: "api" as const,
    event: "cards.get",
    status: 404,
    requestId: "api-request",
    context: {
      boardId,
      cardLookup: { reason: "key_as_id" as const, key: "JC-129" },
    },
  };
  vi.spyOn(adminApi, "getJournal")
    .mockResolvedValueOnce(page)
    .mockResolvedValue({ ...page, linked: [linked], incompleteLinks: true });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  await user.type(
    await screen.findByRole("textbox", { name: "Support code" }),
    "mcp-call",
  );
  await user.click(screen.getByRole("button", { name: "Search" }));
  expect(await screen.findByRole("link", { name: boardId })).toHaveAttribute(
    "href",
    "/admin/boards/" + boardId,
  );
  expect(screen.getByText(/Some API responses are missing/)).toBeVisible();
  expect(screen.getByText("HTTP 404")).toBeVisible();
});

it("shows a live storage fault separately from operation results", async () => {
  vi.spyOn(adminApi, "getJournal").mockResolvedValue({
    ...page,
    faults: ["write", "proxy_address"],
  });
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Recent events could not be written",
  );
  expect(screen.getByText(/Proxy event intake is unavailable/)).toBeVisible();
  expect(screen.getByText("HTTP 409")).toBeVisible();
});

it("keeps historical card errors explicit in the clipboard without copying unknown payload fields", async () => {
  const record = {
    ...page.records[0],
    source: "api" as const,
    event: "cards.get",
    status: 404,
    code: "not_found",
    body: "private input",
    context: { extra: "private input", actor: "agent" as const },
  };
  vi.spyOn(adminApi, "getJournal").mockResolvedValue({
    ...page,
    records: [record],
  });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  await user.click(await screen.findByText("HTTP 404"));
  await user.click(screen.getByRole("button", { name: "Copy diagnostics" }));
  const text = await navigator.clipboard.readText();
  expect(text).toContain("not recorded");
  expect(text).not.toContain("private input");
});
