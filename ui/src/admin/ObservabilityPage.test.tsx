import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import type { JournalPage } from "@janosik/shared";
import { formatDate, I18nProvider } from "@/i18n";
import i18n, { ensureLocale } from "@/i18n/i18n";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { resetAppVersionCache } from "@/utils/app-version";
import { adminApi } from "./admin-client";
import AdminApp from "./AdminApp";
import { adminMessage } from "./admin-i18n";
import { FakeAdminServer } from "./test/fake-admin-server";

/**
 * Observability page (TASK-64) — the backend snapshot plus the frontend
 * panel that describes the build of the UI serving the panel.
 */

const t = (
  key: Parameters<typeof adminMessage>[0],
  params?: Record<string, string | number>,
) => adminMessage(key, "en", params);
const ru = (key: Parameters<typeof adminMessage>[0]) => adminMessage(key, "ru");

function renderObservability() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/observability"]}>
              <Routes>
                <Route path="/admin/*" element={<AdminApp />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </ToastProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

/** The fake API plus the build manifest the frontend panel fetches. */
function fetchWithManifest(server: FakeAdminServer): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/version.json")) {
      return new Response(
        JSON.stringify({
          version: "9.9.9",
          commit: "abc1234",
          build: "janosik-deadbeef",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return server.fetchImpl(input, init);
  }) as typeof fetch;
}

function renderWith(server: FakeAdminServer) {
  vi.stubGlobal("fetch", fetchWithManifest(server));
  return renderObservability();
}

function requireElement(
  element: Element | null,
  description: string,
): HTMLElement {
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Expected ${description} to be in the document`);
  }
  return element;
}

/** The `<tr>` that owns the exact text (e.g. a database table name). */
function rowFor(name: string): HTMLElement {
  return requireElement(
    screen.getByText(name).closest("tr"),
    `row for ${name}`,
  );
}

/** The `<section>` panel that owns the heading with this exact name. */
function panelFor(heading: string): HTMLElement {
  return requireElement(
    screen.getByRole("heading", { name: heading }).closest("section"),
    `panel for ${heading}`,
  );
}

function observabilityRequests(server: FakeAdminServer) {
  return server.requests.filter(
    (request) =>
      request.method === "GET" && request.path === "/admin/observability",
  );
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
  resetAppVersionCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetAppVersionCache();
  // RU scenarios switch the shared i18n singleton; leave EN selected so the
  // existing EN-only tests stay order-independent.
  if (!i18n.language.startsWith("en")) await i18n.changeLanguage("en");
  localStorage.removeItem("janosik-lang");
});

describe("ObservabilityPage", () => {
  it("shows the frontend build next to the backend runtime", async () => {
    vi.stubGlobal("fetch", fetchWithManifest(new FakeAdminServer()));
    renderObservability();

    // Backend runtime panel (from the API)…
    expect(
      await screen.findByText(t("admin.observability.health")),
    ).toBeTruthy();
    // …and the frontend panel (from version.json).
    expect(await screen.findByText("9.9.9")).toBeTruthy();
    expect(screen.getByText("janosik-deadbeef")).toBeTruthy();
    expect(screen.getByText("abc1234")).toBeTruthy();
  });

  it("labels database table cells for the phone card layout", async () => {
    const server = new FakeAdminServer();
    server.observability.database.tables = [
      { name: "Board", rows: 12, sizeBytes: 2048 },
    ];
    vi.stubGlobal("fetch", fetchWithManifest(server));
    renderObservability();

    const row = (await screen.findByText("Board")).closest("tr");
    expect(row).not.toBeNull();
    const cells = row?.querySelectorAll("td") ?? [];
    expect(cells).toHaveLength(3);
    expect(cells[0]).toHaveAttribute("data-label", "Table");
    expect(cells[1]).toHaveAttribute("data-label", "Rows");
    expect(cells[2]).toHaveAttribute("data-label", "Size");
  });

  it("reports the theme and the (unsupported) service worker state", async () => {
    vi.stubGlobal("fetch", fetchWithManifest(new FakeAdminServer()));
    renderObservability();

    // jsdom has no service worker API and defaults to the light theme.
    expect(
      await screen.findByText(t("admin.observability.frontend.theme.light")),
    ).toBeTruthy();
    expect(
      screen.getByText(t("admin.observability.frontend.sw.unsupported")),
    ).toBeTruthy();
    expect(
      screen.getByText(t("admin.observability.frontend.connection.online")),
    ).toBeTruthy();
  });

  it("degrades to dashes when the manifest is missing", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/version.json")) {
        return new Response("", { status: 404 });
      }
      return server.fetchImpl(input, init);
    }) as typeof fetch);
    renderObservability();

    const panel = await screen.findByTestId("admin-observability-frontend");
    expect(panel).toHaveTextContent(t("admin.observability.frontend.build"));
    expect(await screen.findAllByText("—")).not.toHaveLength(0);
  });

  it("wraps a 40-character build commit instead of overflowing its cell", async () => {
    const long = "abcdef1234567890abcdef1234567890abcdef12";
    const server = new FakeAdminServer();
    server.observability.deploy.commit = long;
    const fetchWithLongCommit = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/version.json")) {
        return new Response(
          JSON.stringify({
            version: "9.9.9",
            commit: long,
            build: "janosik-deadbeef",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return server.fetchImpl(input, init);
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchWithLongCommit);
    renderObservability();

    const values = await screen.findAllByText(long);
    expect(values.length).toBeGreaterThanOrEqual(2);
    for (const value of values) {
      expect(value).toHaveClass("break-words");
      expect(value.className).toContain("[overflow-wrap:anywhere]");
    }
  });

  it("shows comment-history counts, bytes and every reason without text", async () => {
    const server = new FakeAdminServer();
    server.observability.commentHistory = {
      available: true,
      revisions: { count: 51, bytes: 2_048 },
      activity: { count: 50, bytes: 3_072 },
      derivedTrimmedRevisions: 3,
      incompleteComments: 10,
      reasons: {
        legacy_cutover: 1,
        revision_limit: 2,
        gdpr_erase: 3,
        writer_gap: 4,
      },
      overBudget: { revisions: 2, activity: 1 },
    };
    vi.stubGlobal("fetch", fetchWithManifest(server));
    renderObservability();

    const panel = await screen.findByTestId(
      "admin-observability-comment-history",
    );
    expect(
      within(panel).getByTestId("admin-observability-history-cache"),
    ).toHaveTextContent(t("admin.observability.history.cache"));
    expect(within(panel).getByTestId("history-revisions")).toHaveClass(
      "flex",
      "items-baseline",
      "justify-between",
    );
    expect(
      within(panel).getByTestId("history-revisions").parentElement,
    ).toHaveClass("grid-cols-1", "sm:grid-cols-2");
    // The baseline row is scoped to the history panel; runtime fields keep
    // the stacked layout that lets long commits and versions wrap.
    expect(
      screen.getByText(t("admin.observability.version")).parentElement,
    ).not.toHaveClass("flex");
    const value = (id: string) =>
      within(panel).getByTestId(`${id}-value`).textContent ?? "";
    expect(value("history-revisions")).toBe("51");
    expect(value("history-revision-bytes")).toBe("2.0 KB");
    expect(value("history-activity")).toBe("50");
    expect(value("history-activity-bytes")).toBe("3.0 KB");
    expect(value("history-derived-trims")).toBe("3");
    expect(value("history-incomplete")).toBe("10");
    expect(value("history-over-budget")).toBe("2 / 1");
    expect(value("history-reason-legacy_cutover")).toBe("1");
    expect(value("history-reason-revision_limit")).toBe("2");
    expect(value("history-reason-gdpr_erase")).toBe("3");
    expect(value("history-reason-writer_gap")).toBe("4");
    for (const label of [
      "admin.observability.history.derivedTrims",
      "admin.observability.history.overBudget",
      "admin.observability.history.reason.legacy_cutover",
      "admin.observability.history.reason.revision_limit",
      "admin.observability.history.reason.gdpr_erase",
      "admin.observability.history.reason.writer_gap",
    ] as const) {
      expect(within(panel).getByText(t(label))).toBeVisible();
    }
    expect(panel).not.toHaveTextContent("SECRET COMMENT BODY");
  });

  it("shows unavailable history metrics as dashes, never as zeros", async () => {
    const server = new FakeAdminServer();
    server.observability.commentHistory = {
      available: false,
      revisions: { count: 51, bytes: 2_048 },
      activity: { count: 50, bytes: 3_072 },
      derivedTrimmedRevisions: 3,
      incompleteComments: 10,
      reasons: {
        legacy_cutover: 1,
        revision_limit: 2,
        gdpr_erase: 3,
        writer_gap: 4,
      },
      overBudget: { revisions: 2, activity: 1 },
    };
    vi.stubGlobal("fetch", fetchWithManifest(server));
    renderObservability();

    const panel = await screen.findByTestId(
      "admin-observability-comment-history",
    );
    expect(
      within(panel).getByTestId("admin-observability-history-unavailable"),
    ).toBeVisible();
    for (const id of [
      "history-revisions",
      "history-revision-bytes",
      "history-activity",
      "history-activity-bytes",
      "history-derived-trims",
      "history-incomplete",
      "history-over-budget",
      "history-reason-legacy_cutover",
      "history-reason-revision_limit",
      "history-reason-gdpr_erase",
      "history-reason-writer_gap",
    ]) {
      expect(within(panel).getByTestId(`${id}-value`)).toHaveTextContent("—");
    }
  });

  it("shows backend version, environment, uptime, deploy time and commit", async () => {
    const server = new FakeAdminServer();
    const startedAt = Date.UTC(2026, 0, 2, 15, 4);
    server.observability.version = "2.4.0";
    server.observability.nodeEnv = "production";
    server.observability.uptimeSec = 5_400;
    server.observability.deploy = { startedAt, commit: "beefcafe" };
    server.observability.database.sizeBytes = 12_345_678;
    server.observability.database.sizePretty = "11.8 MB";
    renderWith(server);

    expect(
      await screen.findByText(t("admin.observability.node")),
    ).toBeVisible();
    expect(screen.getByText(t("admin.observability.version"))).toBeVisible();
    expect(screen.getByText("2.4.0")).toBeVisible();
    expect(screen.getByText("production")).toBeVisible();
    expect(screen.getByText(t("admin.observability.uptime"))).toBeVisible();
    expect(screen.getByText("90 min")).toBeVisible();
    expect(screen.getByText(t("admin.observability.started"))).toBeVisible();
    expect(screen.getByText(formatDate(startedAt, "en", true))).toBeVisible();
    expect(screen.getByText("beefcafe")).toBeVisible();
    expect(screen.getByText(t("admin.observability.dbSize"))).toBeVisible();
    expect(screen.getByText("11.8 MB")).toBeVisible();
    // The backend version and the manifest version are two distinct values.
    expect(screen.getByText("9.9.9")).toBeVisible();
  });

  it("lists every database table with its row count, KB size and the database total", async () => {
    const server = new FakeAdminServer();
    server.observability.database = {
      sizeBytes: 1_610_612_736,
      sizePretty: "1.5 GB",
      tables: [
        { name: "EmptyTable", rows: 0, sizeBytes: 0 },
        { name: "TinyTable", rows: 3, sizeBytes: 128 },
        { name: "Board", rows: 12, sizeBytes: 2_048 },
        { name: "AuditLog", rows: 5_000, sizeBytes: 1_048_576 },
        { name: "CommandLog", rows: 900_000, sizeBytes: 5_242_880 },
      ],
    };
    renderWith(server);

    expect(
      await screen.findByText(t("admin.observability.tables")),
    ).toBeVisible();
    expect(screen.getByText("1.5 GB")).toBeVisible();
    for (const key of [
      "admin.observability.table.name",
      "admin.observability.table.rows",
      "admin.observability.table.size",
    ] as const) {
      expect(screen.getByRole("columnheader", { name: t(key) })).toBeVisible();
    }
    expect(screen.getByRole("table").querySelectorAll("tbody tr")).toHaveLength(
      5,
    );

    // Table cells use whole KB: 128 B rounds to 0 KB and 1 MiB stays 1024 KB.
    const expected = [
      ["EmptyTable", "0", "0 KB"],
      ["TinyTable", "3", "0 KB"],
      ["Board", "12", "2 KB"],
      ["AuditLog", "5000", "1024 KB"],
      ["CommandLog", "900000", "5120 KB"],
    ] as const;
    for (const [name, rows, size] of expected) {
      const row = rowFor(name);
      expect(within(row).getByText(rows)).toBeVisible();
      expect(within(row).getByText(size)).toBeVisible();
    }
  });

  it("keeps the database total and headers when the API reports no tables", async () => {
    const server = new FakeAdminServer();
    server.observability.database = {
      sizeBytes: 524_288,
      sizePretty: "512.0 KB",
      tables: [],
    };
    renderWith(server);

    expect(
      await screen.findByText(t("admin.observability.tables")),
    ).toBeVisible();
    expect(screen.getByText("512.0 KB")).toBeVisible();
    const table = screen.getByRole("table");
    for (const key of [
      "admin.observability.table.name",
      "admin.observability.table.rows",
      "admin.observability.table.size",
    ] as const) {
      expect(
        within(table).getByRole("columnheader", { name: t(key) }),
      ).toBeVisible();
    }
    expect(table.querySelectorAll("tbody tr")).toHaveLength(0);
    // No fabricated table row and no size cell when there is nothing to list.
    expect(screen.queryByText("0 KB")).toBeNull();
  });

  it("renders each queue with pending/processed/failed counts and its backend", async () => {
    const server = new FakeAdminServer();
    server.observability.jobs.queues = [
      {
        name: "broadcast",
        pending: 4,
        processed: 11,
        failed: 2,
        backend: "redis",
      },
      {
        name: "maintenance",
        pending: 0,
        processed: 0,
        failed: 0,
        backend: "memory",
      },
    ];
    renderWith(server);

    expect(
      await screen.findByText(t("admin.observability.queues")),
    ).toBeVisible();
    const broadcast = screen.getByTestId("admin-queue-broadcast");
    expect(within(broadcast).getByText("broadcast")).toBeVisible();
    expect(
      within(broadcast).getByText(
        t("admin.observability.queue.counts", {
          pending: 4,
          done: 11,
          failed: 2,
        }),
      ),
    ).toBeVisible();
    expect(within(broadcast).getByText("redis")).toBeVisible();

    const maintenance = screen.getByTestId("admin-queue-maintenance");
    expect(
      within(maintenance).getByText(
        t("admin.observability.queue.counts", {
          pending: 0,
          done: 0,
          failed: 0,
        }),
      ),
    ).toBeVisible();
    expect(within(maintenance).getByText("memory")).toBeVisible();
  });

  it("keeps the previous combined reading out of the SSE total on older servers", async () => {
    const server = new FakeAdminServer();
    server.observability.jobs.realtime = {
      boards: 2,
      clients: 987,
      slowDrops: 0,
    };
    renderWith(server);
    const panel = within(await screen.findByTestId("admin-realtime"));
    expect(panel.getByText(t("admin.sse.unavailable"))).toBeVisible();
    expect(panel.queryByText("987")).toBeNull();
    expect(panel.queryByRole("slider")).toBeNull();
  });

  it("refreshes minute readings and lets the slider inspect zero and nonzero samples", async () => {
    const server = new FakeAdminServer();
    const user = userEvent.setup();
    const live = server.observability.jobs.realtime;
    const at = Date.now();
    live.sampledAt = at;
    live.samples = [
      { at: at - 60_000, active: 0 },
      { at, active: 0 },
    ];
    renderWith(server);
    const panel = within(await screen.findByTestId("admin-realtime"));
    expect(panel.getByRole("slider")).toHaveAttribute(
      "aria-valuetext",
      expect.stringContaining("Open streams: 0"),
    );
    live.clients = 8;
    live.sampledAt = at + 60_000;
    live.samples.push({ at: at + 60_000, active: 6 });
    await user.click(
      panel.getByRole("button", { name: t("admin.common.refresh") }),
    );
    const slider = await panel.findByRole("slider");
    expect(slider).toHaveAttribute(
      "aria-valuetext",
      expect.stringContaining("Open streams: 6"),
    );
    expect(
      panel.getByText(t("admin.sse.active")).nextElementSibling,
    ).toHaveTextContent("8");
    fireEvent.change(slider, { target: { value: "1" } });
    expect(slider).toHaveAttribute(
      "aria-valuetext",
      expect.stringContaining("Open streams: 0"),
    );
  });

  it("shows transcode, realtime and demo job counters", async () => {
    const server = new FakeAdminServer();
    server.observability.jobs.transcode = { pending: 7, done: 30, failed: 3 };
    server.observability.jobs.realtime = {
      boards: 2,
      clients: 5,
      presenceSessions: 4,
      sampledAt: Date.now(),
      samples: [],
      slowDrops: 11,
    };
    server.observability.jobs.demo = { running: true, boardId: "board-1" };
    renderWith(server);

    await screen.findByText(t("admin.observability.jobs.transcode"));
    const jobs = panelFor(t("admin.observability.jobs"));
    expect(
      within(jobs).getByText(t("admin.observability.jobs.transcode")),
    ).toBeVisible();
    expect(within(jobs).getByText("7 / 30 / 3")).toBeVisible();
    const sse = within(screen.getByTestId("admin-realtime"));
    expect(
      sse.getByText(t("admin.sse.active")).nextElementSibling,
    ).toHaveTextContent("5");
    expect(
      sse.getByText(t("admin.sse.presence")).nextElementSibling,
    ).toHaveTextContent("4");
    expect(
      sse.getByText(t("admin.sse.drops")).nextElementSibling,
    ).toHaveTextContent("11");
    expect(sse.getByText(t("admin.sse.waiting"))).toBeVisible();
    expect(
      within(jobs).getByText(t("admin.observability.jobs.demo")),
    ).toBeVisible();
    expect(within(jobs).getByText(t("admin.observability.on"))).toBeVisible();
  });

  it("renders zero job counters as zero and omits an empty queue grid", async () => {
    const server = new FakeAdminServer();
    server.observability.jobs.queues = [];
    renderWith(server);

    await screen.findByRole("heading", { name: t("admin.observability.jobs") });
    const jobs = panelFor(t("admin.observability.jobs"));
    expect(within(jobs).getByText("0 / 0 / 0")).toBeVisible();
    expect(
      within(screen.getByTestId("admin-realtime")).getAllByText("0"),
    ).toHaveLength(4);
    expect(within(jobs).getByText(t("admin.observability.off"))).toBeVisible();
    expect(within(jobs).queryByText("—")).toBeNull();
    expect(
      within(jobs).queryByText(t("admin.observability.queues")),
    ).toBeNull();
  });

  it("marks healthy and failing checks with text and keeps their details", async () => {
    const server = new FakeAdminServer();
    server.observability.health = [
      { name: "database", ok: true, detail: "SELECT 1" },
      { name: "worker", ok: false, detail: "connection refused" },
    ];
    renderWith(server);

    await screen.findByText("database");
    const health = panelFor(t("admin.observability.health"));
    const healthyRow = requireElement(
      within(health).getByText("database").parentElement,
      "healthy health row",
    );
    expect(
      within(healthyRow).getByText(t("admin.observability.ok")),
    ).toBeVisible();
    expect(within(healthyRow).getByText("SELECT 1")).toBeVisible();

    const failingRow = requireElement(
      within(health).getByText("worker").parentElement,
      "failing health row",
    );
    // The status is readable as text, not conveyed by colour alone.
    expect(
      within(failingRow).getByText(t("admin.observability.fail")),
    ).toBeVisible();
    expect(within(failingRow).getByText("connection refused")).toBeVisible();
  });

  it("renders an available but empty comment history as zero, not unavailable", async () => {
    const server = new FakeAdminServer();
    renderWith(server);

    const panel = await screen.findByTestId(
      "admin-observability-comment-history",
    );
    expect(
      within(panel).queryByTestId("admin-observability-history-unavailable"),
    ).toBeNull();
    const value = (id: string) =>
      within(panel).getByTestId(`${id}-value`).textContent;
    expect(value("history-revisions")).toBe("0");
    expect(value("history-revision-bytes")).toBe("0 B");
    expect(value("history-activity")).toBe("0");
    expect(value("history-activity-bytes")).toBe("0 B");
    expect(value("history-derived-trims")).toBe("0");
    expect(value("history-incomplete")).toBe("0");
    expect(value("history-over-budget")).toBe("0 / 0");
    for (const reason of [
      "history-reason-legacy_cutover",
      "history-reason-revision_limit",
      "history-reason-gdpr_erase",
      "history-reason-writer_gap",
    ]) {
      expect(value(reason)).toBe("0");
    }
  });

  it("recovers from a failed observability request through Retry", async () => {
    const server = new FakeAdminServer();
    server.failNext = ["/admin/observability"];
    renderWith(server);

    const alert = await screen.findByTestId("admin-error-state");
    expect(alert).toHaveAttribute("role", "alert");
    expect(within(alert).getByText(t("admin.common.error"))).toBeVisible();
    expect(within(alert).getByText(t("admin.common.errorHint"))).toBeVisible();
    // A failed snapshot replaces the whole panel, including the frontend card.
    expect(screen.queryByTestId("admin-observability-frontend")).toBeNull();

    await userEvent.click(
      within(alert).getByRole("button", { name: t("admin.common.retry") }),
    );

    expect(
      await screen.findByText(t("admin.observability.health")),
    ).toBeVisible();
    expect(screen.getByText("0.1.0")).toBeVisible();
    expect(
      within(screen.getByTestId("admin-observability-frontend")).getByText(
        "9.9.9",
      ),
    ).toBeVisible();
    expect(screen.queryByTestId("admin-error-state")).toBeNull();
    expect(observabilityRequests(server)).toHaveLength(2);
  });

  it("shows the generic error state for a 503 without leaking the server body", async () => {
    const server = new FakeAdminServer();
    server.failNextStatuses.push({
      path: "/admin/observability",
      status: 503,
      body: { message: "upstream unavailable" },
    });
    renderWith(server);

    const alert = await screen.findByTestId("admin-error-state");
    expect(alert).toHaveAttribute("role", "alert");
    expect(within(alert).getByText(t("admin.common.error"))).toBeVisible();
    expect(within(alert).getByTestId("admin-error-retry")).toBeEnabled();
    expect(alert).not.toHaveTextContent("upstream unavailable");
    expect(screen.queryByTestId("admin-observability-frontend")).toBeNull();
    expect(observabilityRequests(server)).toHaveLength(1);
  });

  it("opens logs during a snapshot outage and retries older records in place", async () => {
    const server = new FakeAdminServer();
    server.failNext = ["/admin/observability"];
    const firstPage: JournalPage = {
      records: [
        {
          id: "1:2",
          time: 100,
          source: "api",
          level: "warn",
          event: "first_event",
        },
      ],
      nextCursor: "1:2",
      rejected: 0,
      transportDropped: { api: 1, mcp: 2 },
      storage: {
        files: [],
        usedBytes: 0,
        maxBytes: 1048576000,
        maxFiles: 10,
        oldestAt: 50,
        latestAt: 100,
        rotatedAt: null,
      },
    };
    const unavailable = Object.assign(new Error("unavailable"), {
      status: 503,
    });
    const read = vi
      .spyOn(adminApi, "getJournal")
      .mockResolvedValueOnce(firstPage)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce({
        ...firstPage,
        records: [
          {
            id: "1:1",
            time: 50,
            source: "mcp",
            level: "warn",
            event: "older_event",
          },
        ],
        nextCursor: null,
      });
    try {
      renderWith(server);
      await screen.findByTestId("admin-error-state");
      await userEvent.click(
        screen.getByRole("link", { name: t("admin.journal.title") }),
      );
      expect(await screen.findByText("first_event")).toBeVisible();
      expect(
        screen.getByText(t("admin.journal.mcpRecordsMissing", { count: 2 })),
      ).toBeVisible();
      await userEvent.click(
        screen.getByRole("button", { name: t("admin.journal.more") }),
      );
      expect(
        await screen.findByText(t("admin.journal.unavailable")),
      ).toBeVisible();
      expect(screen.getByText("first_event")).toBeVisible();
      await userEvent.click(
        screen.getByRole("button", { name: t("admin.journal.refresh") }),
      );
      expect(
        await screen.findByText(t("admin.journal.unavailable")),
      ).toBeVisible();
      expect(screen.getByText("first_event")).toBeVisible();
      await userEvent.click(
        screen.getByRole("button", { name: t("admin.journal.more") }),
      );
      expect(await screen.findByText("older_event")).toBeVisible();
      expect(screen.getByText("first_event")).toBeVisible();
      expect(read.mock.calls[3][0]).toEqual(read.mock.calls[1][0]);
      expect(read.mock.calls[3][0].cursor).toBe("1:2");
    } finally {
      read.mockRestore();
    }
  });

  it("renders the database panel in Russian with localized headers and phone labels", async () => {
    const server = new FakeAdminServer();
    const startedAt = Date.UTC(2026, 0, 2, 15, 4);
    server.observability.version = "3.1.4";
    server.observability.deploy.startedAt = startedAt;
    server.observability.database.tables = [
      { name: "Board", rows: 7, sizeBytes: 2_048 },
    ];
    // A returning RU visitor has this choice persisted before the panel loads;
    // the shared singleton is already initialized in tests, so apply it too.
    localStorage.setItem("janosik-lang", "ru");
    await ensureLocale("ru");
    await i18n.changeLanguage("ru");
    const view = renderWith(server);
    try {
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: ru("admin.observability.title"),
        }),
      ).toBeVisible();
      expect(
        screen.queryByRole("heading", {
          level: 1,
          name: t("admin.observability.title"),
        }),
      ).toBeNull();
      expect(await screen.findByText("3.1.4")).toBeVisible();
      expect(screen.getByText(ru("admin.observability.version"))).toBeVisible();
      expect(screen.getByText(ru("admin.observability.started"))).toBeVisible();
      expect(
        screen.getByText(formatDate(startedAt, "ru", false)),
      ).toBeVisible();
      // The RU catalog string starts with a stray space; the accessible name
      // is trimmed, so compare the normalized heading text.
      expect(
        screen.getByRole("heading", {
          name: ru("admin.observability.tables").trim(),
        }),
      ).toBeVisible();
      for (const key of [
        "admin.observability.table.name",
        "admin.observability.table.rows",
        "admin.observability.table.size",
      ] as const) {
        expect(
          screen.getByRole("columnheader", { name: ru(key) }),
        ).toBeVisible();
      }

      const row = rowFor("Board");
      expect(within(row).getByText("7")).toBeVisible();
      expect(within(row).getByText("2 KB")).toBeVisible();
      const cells = row.querySelectorAll("td");
      expect(cells).toHaveLength(3);
      expect(cells[0]).toHaveAttribute(
        "data-label",
        ru("admin.observability.table.name"),
      );
      expect(cells[1]).toHaveAttribute(
        "data-label",
        ru("admin.observability.table.rows"),
      );
      expect(cells[2]).toHaveAttribute(
        "data-label",
        ru("admin.observability.table.size"),
      );
    } finally {
      view.unmount();
      await i18n.changeLanguage("en");
      localStorage.removeItem("janosik-lang");
    }
  });

  it("localizes health states, job counters and queue counts in Russian", async () => {
    const server = new FakeAdminServer();
    server.observability.jobs.transcode = { pending: 7, done: 30, failed: 3 };
    server.observability.jobs.realtime = {
      boards: 2,
      clients: 5,
      presenceSessions: 4,
      sampledAt: Date.now(),
      samples: [],
      slowDrops: 11,
    };
    server.observability.jobs.demo = { running: true, boardId: "board-1" };
    server.observability.jobs.queues = [
      {
        name: "broadcast",
        pending: 4,
        processed: 11,
        failed: 2,
        backend: "redis",
      },
    ];
    server.observability.health = [
      { name: "database", ok: true, detail: "ok" },
      { name: "worker", ok: false, detail: "connection refused" },
    ];
    localStorage.setItem("janosik-lang", "ru");
    await ensureLocale("ru");
    await i18n.changeLanguage("ru");
    const view = renderWith(server);
    try {
      const health = await screen.findByRole("heading", {
        name: ru("admin.observability.health"),
      });
      expect(health).toBeVisible();
      const healthPanel = panelFor(ru("admin.observability.health"));
      const healthyRow = requireElement(
        within(healthPanel).getByText("database").parentElement,
        "healthy health row",
      );
      expect(
        within(healthyRow).getByText(ru("admin.observability.ok")),
      ).toBeVisible();
      const failingRow = requireElement(
        within(healthPanel).getByText("worker").parentElement,
        "failing health row",
      );
      expect(
        within(failingRow).getByText(ru("admin.observability.fail")),
      ).toBeVisible();
      expect(within(failingRow).getByText("connection refused")).toBeVisible();

      expect(screen.getByText("7 / 30 / 3")).toBeVisible();
      expect(
        screen.getByText(ru("admin.sse.active")).nextElementSibling,
      ).toHaveTextContent("5");
      expect(screen.getByText(ru("admin.observability.on"))).toBeVisible();
      expect(screen.getByText(ru("admin.observability.queues"))).toBeVisible();
      expect(
        screen.getByText(
          adminMessage("admin.observability.queue.counts", "ru", {
            pending: 4,
            done: 11,
            failed: 2,
          }),
        ),
      ).toBeVisible();
    } finally {
      view.unmount();
      await i18n.changeLanguage("en");
      localStorage.removeItem("janosik-lang");
    }
  });
});
