import { afterEach, expect, it, vi } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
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

function openJournal() {
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  return userEvent.setup();
}

it.each([
  ["commandId", "Find by command ID", 100, 200],
  ["runId", "Find by run ID", 200, 100],
] as const)(
  "returns from %s with the latest storage budget and health",
  async (key, button, from, to) => {
    const records = [{ ...page.records[0], [key]: "ref-code" }];
    const before = {
      ...page,
      records,
      storage: {
        ...page.storage,
        maxBytes: from * 10485760,
        retentionRevision: "66bc47e8-325f-4b6c-821b-6289ac2a322e",
      },
    };
    const after = {
      ...page,
      records,
      storage: { ...page.storage, maxBytes: to * 10485760 },
    };
    const get = vi
      .spyOn(adminApi, "getJournal")
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce({ ...after, faults: ["write"], rejected: 4 })
      .mockResolvedValue(after);
    const update = vi
      .spyOn(adminApi, "updateJournalRetention")
      .mockResolvedValue({ ok: true });
    const user = openJournal();
    await user.click(await screen.findByText("Move card"));
    await user.click(screen.getByRole("button", { name: button }));
    expect(get).toHaveBeenLastCalledWith({ requestId: "ref-code", match: key });
    await user.click(screen.getByText("Log storage"));
    const limit = screen.getByRole("combobox", { name: "Limit per file" });
    await user.selectOptions(limit, String(to));
    const save = screen.getByRole("button", { name: "Save limit" });
    await user.click(save);
    await screen.findByText(/Recent events could not/);
    await user.click(screen.getByRole("button", { name: "Back to events" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Recent events could not/,
    );
    expect(screen.getByText("Some records are missing")).toBeVisible();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "max",
      String(after.storage.maxBytes),
    );
    expect(limit).toHaveValue(String(to));
    expect(save).toBeDisabled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      to,
      from,
      expect.any(String),
      before.storage.retentionRevision,
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.queryByText(/Recent events could not/)).toBeNull();
    expect(screen.queryByText("Some records are missing")).toBeNull();
  },
);

it("does not restore rows and cursors from an evicted segment", async () => {
  vi.spyOn(adminApi, "getJournal")
    .mockResolvedValueOnce({ ...page, nextCursor: "8:6", faults: ["write"] })
    .mockResolvedValueOnce({
      ...page,
      records: [],
      storage: { ...page.storage, oldestAt: page.records[0].time + 1 },
    });
  const user = openJournal();
  await user.click(await screen.findByText("Move card"));
  await user.click(
    screen.getByRole("button", { name: "Find related records" }),
  );
  await user.click(screen.getByRole("button", { name: "Back to events" }));
  expect(screen.getByText(/rotated out/)).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Load older records" }),
  ).toBeNull();
  expect(screen.queryByText("Move card")).toBeNull();
  expect(screen.queryByText(/Recent events could not/)).toBeNull();
  await vi.waitFor(() =>
    expect(screen.getByRole("heading", { name: "Events" })).toHaveFocus(),
  );
});

it("waits for the server delay on pagination, retries the same cursor and exposes no arbitrary error details", async () => {
  const first = { ...page, nextCursor: "8:6" };
  const request = vi
    .spyOn(adminApi, "getJournal")
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(
      Object.assign(new Error("private"), {
        status: 429,
        body: { retryAfter: 1, message: "untrusted" },
      }),
    )
    .mockResolvedValue({
      ...page,
      records: [{ ...page.records[0], id: "8:4", event: "archive_card" }],
    });
  const user = openJournal();
  const more = await screen.findByRole("button", {
    name: "Load older records",
  });
  await user.click(more);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Too many requests");
  expect(alert).toHaveTextContent("Retry in 1 s");
  expect(alert).not.toHaveTextContent(/untrusted|private|disk/);
  const retry = screen.getByRole("button", { name: "Retry" });
  expect(retry).toBeDisabled();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  expect(more).toBeDisabled();
  expect(screen.getByText("Move card")).toBeVisible();
  await waitFor(() => expect(retry).toBeEnabled(), { timeout: 3000 });
  await user.click(retry);
  expect(request.mock.calls[2]).toEqual(request.mock.calls[1]);
  expect(await screen.findByText("Archive card")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not invent a retry deadline and distinguishes a denied search from a storage failure", async () => {
  const request = vi
    .spyOn(adminApi, "getJournal")
    .mockRejectedValueOnce(Object.assign(new Error(), { status: 429 }))
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce(Object.assign(new Error(), { status: 403 }));
  const user = openJournal();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Too many requests",
  );
  expect(screen.queryByText(/Retry in/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await user.type(
    screen.getByRole("textbox", { name: "Support code" }),
    "safe-id",
  );
  await user.click(screen.getByRole("button", { name: "Search" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Access to logs denied",
  );
  expect(screen.queryByText(/disk space/)).toBeNull();
  expect(screen.getByText("Move card")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(3);
});

it("disambiguates a card key, pages the filtered history, and returns from a request to the same event", async () => {
  const boardId = "cmwtwyksb000didww4jj2t3pm";
  const record = {
    ...page.records[0],
    id: "object-1",
    source: "api" as const,
    event: "duplicate_card",
    requestId: "request-1",
    upstreamRequestId: undefined,
    status: 200,
    outcome: "changed" as const,
    entities: [
      {
        kind: "card" as const,
        role: "target" as const,
        ref: "ref_" + "b".repeat(40),
        key: "JC-8",
        boardId,
      },
      {
        kind: "card" as const,
        role: "returned" as const,
        ref: "ref_" + "a".repeat(40),
        key: "JC-129",
        boardId,
      },
    ],
  };
  const full = {
    records: [record],
    nextCursor: "next",
    boards: [boardId],
    incomplete: true,
    observedSince: record.time - 5000,
    pendingDeliveries: 3,
  };
  vi.spyOn(adminApi, "getJournal")
    .mockResolvedValueOnce(page)
    .mockResolvedValue({
      ...page,
      records: [],
      storage: { ...page.storage, oldestAt: record.time + 100 },
    });
  const history = vi
    .spyOn(adminApi, "getJournalHistory")
    .mockResolvedValueOnce({
      ...full,
      boards: [boardId, "ref_" + "b".repeat(40)],
    })
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce({
      ...full,
      records: [{ ...record, id: "object-2", event: "restore_card" }],
      nextCursor: null,
    });
  const user = openJournal();
  await screen.findByText("Move card");
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Search by" }),
    "card",
  );
  await user.type(
    screen.getByRole("textbox", { name: "Key or ID" }),
    "JC-129{Enter}",
  );
  expect(await screen.findByText(/multiple boards/)).toBeVisible();
  expect(screen.queryByText("Duplicate card")).toBeNull();
  await user.click(screen.getByRole("button", { name: boardId }));
  expect(screen.getByText(/History is incomplete/)).toBeVisible();
  const heading = document.getElementById("journal-entry-object-1");
  expect(heading).toHaveTextContent("JC-129");
  expect(heading).not.toHaveTextContent("JC-8");
  expect(screen.getByText(/History tracked since/)).toBeVisible();
  expect(screen.getByText(/Pending delivery to the log 3/)).toBeVisible();
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Outcome" }),
    "changes",
  );
  await user.click(screen.getByRole("button", { name: "Load older records" }));
  expect(history).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "card",
      value: "JC-129",
      boardId,
      mode: "changes",
      cursor: "next",
    }),
  );
  const restored = await screen.findByText("Restore card");
  await user.click(restored);
  await user.click(
    within(restored.closest("details")!).getByRole("button", {
      name: "Find related records",
    }),
  );
  expect(
    await screen.findByText(/Technical details may have expired/),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to history" }));
  await vi.waitFor(() =>
    expect(document.activeElement?.textContent).toContain("Restore card"),
  );
  expect(screen.getByRole("combobox", { name: "Outcome" })).toHaveValue(
    "changes",
  );
  expect(screen.getByText("Duplicate card")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Load older records" }),
  ).toBeNull();
});

it("reports an unknown write before the final HTTP 200 even across pages", async () => {
  const requestId = "mcp-call";
  const result = {
    ...page.records[0],
    source: "mcp" as const,
    requestId,
    status: 200,
    event: "http_request",
  };
  const pending = {
    ...result,
    id: "8:5",
    time: result.time - 1,
    event: "tool.janosik_add_comment",
    level: "warn" as const,
    status: undefined,
    code: "unknown_write_outcome",
  };
  vi.spyOn(adminApi, "getJournal")
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, records: [result], nextCursor: "8:6" })
    .mockResolvedValueOnce({ ...page, records: [pending] });
  const user = openJournal();
  await screen.findByText("Move card");
  await user.type(
    screen.getByRole("textbox", { name: "Support code" }),
    requestId + "{Enter}",
  );
  await user.click(
    await screen.findByRole("button", { name: "Load older records" }),
  );
  const summary = within(
    (await screen.findByText("Issue in loaded records")).closest("dl")!,
  );
  expect(summary.getByText(/Write outcome unknown/)).toBeVisible();
  expect(summary.getByText(/duplicate/)).toBeVisible();
  expect(summary.getByText(/HTTP 200/)).toBeVisible();
  expect(summary.queryByText("Later operation confirmed")).toBeNull();
});

it("copies only approved JSON fields and distinguishes an empty response", async () => {
  const record = {
    ...page.records[0],
    schema: 1 as const,
    source: "api" as const,
    event: "admin.auth.post",
    status: 204,
    context: {
      method: "POST",
      route: "admin/auth/logout",
      actor: "admin" as const,
      response: "complete" as const,
      body: "raw body",
      headers: "private",
    },
    owner: "secret",
    body: "ignored",
    url: "https://private.example",
  };
  vi.spyOn(adminApi, "getJournal").mockResolvedValue({
    ...page,
    records: [record],
  });
  const user = openJournal();
  await user.click(await screen.findByText("Admin sign-out"));
  await user.click(screen.getByText("What was sent"));
  await user.click(screen.getByRole("button", { name: "Copy: What was sent" }));
  const request = JSON.parse(await navigator.clipboard.readText());
  expect(request).toMatchObject({ method: "POST", route: "admin/auth/logout" });
  expect(request).not.toHaveProperty("headers");
  await user.click(screen.getByText("Server response"));
  expect(screen.getByText("Empty response body.")).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: "Copy: Server response" }),
  );
  expect(JSON.parse(await navigator.clipboard.readText())).toMatchObject({
    status: 204,
    response: "complete",
  });
  await user.click(screen.getByRole("button", { name: "Copy diagnostics" }));
  const copy = await navigator.clipboard.readText();
  expect(copy).toContain("Admin sign-out");
  expect(copy).toContain("admin/auth/logout");
  expect(copy).not.toMatch(/raw body|private|secret|ignored/);
});

it("follows an API request to verified objects and restores the original support results", async () => {
  const requestId = "trace.123";
  const record = {
    ...page.records[0],
    source: "api" as const,
    requestId,
    status: 200,
    upstreamRequestId: undefined,
  };
  vi.spyOn(adminApi, "getJournal").mockResolvedValue({
    ...page,
    records: [record],
  });
  const history = vi.spyOn(adminApi, "getJournalHistory").mockResolvedValue({
    records: [
      {
        ...record,
        id: "10",
        outcome: "read",
        entities: [
          {
            role: "target",
            kind: "card",
            key: "JC-129",
            ref: "ref_" + "a".repeat(40),
          },
        ],
      },
    ],
    boards: [],
    nextCursor: null,
    incomplete: false,
  });
  const user = openJournal();
  await screen.findByText("Move card");
  await user.type(
    screen.getByRole("textbox", { name: "Support code" }),
    requestId + "{Enter}",
  );
  await user.click(screen.getByText("Move card"));
  await user.click(screen.getByRole("button", { name: "Request objects" }));
  expect(history).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "request", value: requestId }),
  );
  expect(screen.getByText("Card · JC-129")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Object ID" })).toHaveValue(
    requestId,
  );
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  await vi.waitFor(() =>
    expect(document.activeElement?.textContent).toContain("Move card"),
  );
  expect(screen.getByRole("textbox", { name: "Support code" })).toHaveValue(
    requestId,
  );
});

it.each([
  ["card", "id:JC-007"],
  ["epic", "id:EP-8"],
  ["command", "sync.12"],
  ["command", "sync:12"],
  ["request", "trace.123"],
])("forwards valid %s lookup %s without rewriting it", async (kind, value) => {
  vi.spyOn(adminApi, "getJournal").mockResolvedValue(page);
  const history = vi.spyOn(adminApi, "getJournalHistory").mockResolvedValue({
    records: [],
    boards: [],
    nextCursor: null,
    incomplete: false,
  });
  const user = openJournal();
  await screen.findByText("Move card");
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Search by" }),
    kind,
  );
  if (value.startsWith("id:"))
    expect(screen.getByText(/prefix it with id:/)).toHaveTextContent(value);
  await user.type(
    screen.getByRole("textbox", { name: /^Key or ID$|^Object ID$/ }),
    value + "{Enter}",
  );
  expect(history).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind, value }),
  );
});

it.each([
  [79, false],
  [80, true],
  [102, true],
] as const)(
  "shows a separate PostgreSQL warning at %s percent",
  async (used, warn) => {
    vi.spyOn(adminApi, "getJournal").mockResolvedValue({
      ...page,
      historyCapacity: {
        historyBytes: used * 1024 - 1024,
        queueBytes: 1024,
        budgetBytes: 100 * 1024,
        sampledAt: Date.now(),
        change: { bytes: 2048, since: Date.now() - 300000 },
      },
    });
    render(
      <I18nProvider>
        <MemoryRouter>
          <JournalPage canChangeRetention={false} />
        </MemoryRouter>
      </I18nProvider>,
    );
    const title = await screen.findByText("PostgreSQL history");
    expect(Boolean(screen.queryByText(/Check the free disk space/))).toBe(warn);
    await userEvent.click(title);
    expect(screen.getByText("Delivery queue")).toBeVisible();
    expect(screen.getByText("+2 KiB")).toBeVisible();
  },
);

it.each(["user", "token", "session", "admin"])(
  "keeps the board on another %s search even without the collector",
  async (kind) => {
    vi.spyOn(adminApi, "getJournal").mockRejectedValue({ status: 503 });
    const history = vi.spyOn(adminApi, "getJournalHistory").mockResolvedValue({
      records: [],
      boards: [],
      nextCursor: null,
      incomplete: false,
      historyCapacity: {
        historyBytes: 9000,
        queueBytes: 1000,
        budgetBytes: 10000,
        sampledAt: Date.now(),
        change: null,
      },
    });
    const user = openJournal();
    await screen.findByText(/The log service is unavailable/);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Search by" }),
      kind,
    );
    await user.type(
      screen.getByRole("textbox", { name: "Object ID" }),
      "actor-one",
    );
    await user.type(
      screen.getByRole("textbox", { name: "Board ID, if known" }),
      "board-one{Enter}",
    );
    expect(await screen.findByText("PostgreSQL history")).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "Board ID, if known" }),
    ).toHaveValue("board-one");
    await user.type(
      screen.getByRole("textbox", { name: "Object ID" }),
      "{Enter}",
    );
    expect(history).toHaveBeenCalledTimes(2);
    expect(history).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind,
        value: "actor-one",
        boardId: "board-one",
      }),
    );
  },
);

it("shows the recorded build for distinct releases without guessing a legacy build", async () => {
  const versions = [
    "0.3.0-janosik-11111111",
    "0.3.0-janosik-22222222",
    "0.3.0",
  ];
  vi.spyOn(adminApi, "getJournal").mockResolvedValue({
    ...page,
    records: versions.map((release, i) => ({
      id: "1:" + (i + 1),
      time: Date.UTC(2026, 11, 11) + i,
      source: "browser",
      level: "error",
      event: i === 0 ? "browser.javascript" : "browser.unhandled_rejection",
      release,
    })),
  });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <MemoryRouter>
        <JournalPage canChangeRetention />
      </MemoryRouter>
    </I18nProvider>,
  );
  const events = await screen.findByRole("region", { name: "Events" });
  await within(events).findByText("Uncaught JavaScript error");
  expect(
    within(events).getAllByText("Unhandled promise rejection"),
  ).toHaveLength(2);
  const items = within(events).getAllByRole("listitem");
  expect(items).toHaveLength(3);
  for (const [i, row] of items.entries()) {
    await user.click(
      within(row).getByText(
        i === 0 ? "Uncaught JavaScript error" : "Unhandled promise rejection",
      ),
    );
    expect(within(row).getByText("0.3.0")).toBeVisible();
    if (i === 2) expect(within(row).queryByText("Build")).toBeNull();
    else expect(within(row).getByText(versions[i].slice(6))).toBeVisible();
  }
});
