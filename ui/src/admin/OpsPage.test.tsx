import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { I18nProvider, ensureLocale } from "@/i18n";
import { defaultI18n } from "@/i18n/i18n";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { adminApi } from "./admin-client";
import AdminApp from "./AdminApp";
import { adminMessage } from "./admin-i18n";
import { FakeAdminServer } from "./test/fake-admin-server";

/**
 * Operations page (TASK-61/63/68/73) against the fake admin API: every
 * settings block, the write-through request bodies, retention draft
 * validation and the purge/sweep/queue actions.
 *
 * The old `/admin/ops` URL redirects into the Settings hub, so these tests
 * also exercise the real deep-link path into the Ops panel.
 */

const t = (
  key: Parameters<typeof adminMessage>[0],
  params?: Record<string, string | number>,
) => adminMessage(key, "en", params);

const ru = (
  key: Parameters<typeof adminMessage>[0],
  params?: Record<string, string | number>,
) => adminMessage(key, "ru", params);

function renderOps() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/ops"]}>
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

type RecordedRequest = FakeAdminServer["requests"][number];

function requestsFor(server: FakeAdminServer, method: string, path: string) {
  return server.requests.filter(
    (request) => request.method === method && request.path === path,
  );
}

async function waitForRequest(
  server: FakeAdminServer,
  method: string,
  path: string,
): Promise<RecordedRequest | undefined> {
  await waitFor(() =>
    expect(requestsFor(server, method, path).length).toBeGreaterThan(0),
  );
  const matches = requestsFor(server, method, path);
  return matches[matches.length - 1];
}

/** The complete `PUT /admin/ops` payload every Save button emits. */
function opsBody(overrides: Record<string, unknown> = {}) {
  return {
    maintenanceMessage: null,
    perUserRateLimit: null,
    retentionDays: 30,
    maintenanceIntervalMinutes: 0,
    digestIntervalHours: 0,
    reminderLeadHours: 0,
    ...overrides,
  };
}

/**
 * The fake always reports a synchronous sweep. Queue-dashboard tests need the
 * asynchronous response, so answer that one route locally while still
 * recording the request on the shared fake.
 */
function fetchWithQueuedSweeps(server: FakeAdminServer): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input.toString(),
      "http://api.test",
    );
    const path = url.pathname.replace(/^\/api\/v1/, "");
    if (path === "/admin/maintenance/run") {
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      server.requests.push({
        method: init?.method ?? "GET",
        path,
        body,
        query: url.searchParams,
      });
      return new Response(JSON.stringify({ queued: true, results: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return server.fetchImpl(input, init);
  }) as typeof fetch;
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
});

afterEach(async () => {
  // Unmount before switching the shared i18next singleton back, so no mounted
  // subscriber reacts outside act().
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
  if (defaultI18n.language.startsWith("ru")) {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
  }
});

describe("OpsPage", () => {
  it("matches the accessible flag names to visible labels and translates the skip link", async () => {
    await ensureLocale("ru");
    await defaultI18n.changeLanguage("ru");
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();
    for (const flag of server.flags) {
      const key = `admin.flag.${flag.key}.label` as Parameters<typeof ru>[0];
      const name = ru(key);
      expect(await screen.findByRole("switch", { name })).toBeVisible();
      expect(screen.getByText(name, { exact: true })).toBeVisible();
    }
    const skip = screen.getByRole("link", { name: "Перейти к содержимому" });
    expect(skip).toHaveAttribute("href", "#admin-main");
    expect(screen.getByRole("main")).toHaveAttribute("tabindex", "-1");
  });
  it("renders flags with override counts and the maintenance controls", async () => {
    const server = new FakeAdminServer();
    server.flags = [
      {
        key: "registration_open",
        label: "Open registration",
        description: "Allow anyone to create a new account.",
        enabled: true,
        overrides: 3,
        envDefault: true,
        updatedBy: null,
        updatedAt: null,
      },
      {
        key: "public_shares",
        label: "Public board shares",
        description: "Allow read-only public links to boards.",
        enabled: false,
        overrides: 0,
        envDefault: false,
        updatedBy: null,
        updatedAt: null,
      },
    ];
    server.ops = {
      ...server.ops,
      maintenanceMode: true,
      maintenanceMessage: "Read-only until 18:00",
      queuesDashboard: false,
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    expect(
      await screen.findByRole("heading", { name: t("admin.ops.title") }),
    ).toBeVisible();
    expect(screen.getByText(t("admin.ops.subtitle"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.flags"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.flags.hint"))).toBeVisible();
    expect(
      screen.getByText(t("admin.flag.registration_open.label")),
    ).toBeVisible();
    expect(
      screen.getByText(t("admin.flag.registration_open.description")),
    ).toBeVisible();
    expect(
      screen.getByText(t("admin.ops.flagOverrides", { count: 3 })),
    ).toBeVisible();
    expect(
      screen.queryByText(t("admin.ops.flagOverrides", { count: 0 })),
    ).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Open registration" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("switch", { name: "Public board shares" }),
    ).toHaveAttribute("aria-checked", "false");

    expect(screen.getByText(t("admin.ops.maintenance"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.maintenance.hint"))).toBeVisible();
    expect(
      screen.getByRole("switch", { name: t("admin.ops.maintenance") }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(t("admin.ops.maintenanceMessage"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-message")).toHaveValue(
      "Read-only until 18:00",
    );
    // The queue panel is opt-in through the saved setting.
    expect(screen.queryByTestId("admin-ops-open-queues")).toBeNull();
  });

  it("renders rate limit, retention counts and backups, schedule, comms and queues", async () => {
    const server = new FakeAdminServer();
    server.ops = {
      ...server.ops,
      perUserRateLimit: 120,
      retentionDays: 90,
      maintenanceIntervalMinutes: 60,
      digestIntervalHours: 24,
      reminderLeadHours: 12,
      queuesDashboard: true,
    };
    server.retention = {
      retentionDays: null,
      purgeable: { cards: 4, comments: 12, attachments: 3, columns: 2 },
      backups: {
        mode: "external",
        location: "/srv/janosik-backups",
        automatic: false,
        lastBackupAt: null,
        verified: false,
      },
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    await screen.findByTestId("admin-ops-retention-counts");

    expect(screen.getByText(t("admin.ops.rateLimit"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.rateLimit.hint"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.perUserLimit"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-peruser")).toHaveValue("120");

    expect(screen.getByText(t("admin.ops.retention"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.retentionDays"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-retention")).toHaveValue("90");
    expect(
      screen.getByText(t("admin.ops.retention.olderThan", { days: 90 })),
    ).toBeVisible();
    expect(screen.getByTestId("admin-ops-retention-counts")).toHaveTextContent(
      t("admin.ops.retention.purgeable", {
        cards: 4,
        comments: 12,
        attachments: 3,
        columns: 2,
      }),
    );
    expect(screen.getByTestId("admin-ops-backup-status")).toHaveTextContent(
      t("admin.ops.backups.external", { location: "/srv/janosik-backups" }),
    );
    expect(screen.getByText(t("admin.ops.backups.notAutomatic"))).toBeVisible();

    expect(screen.getByText(t("admin.ops.schedule"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.maintenanceInterval"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-maintenance-interval")).toHaveValue(
      "60",
    );

    expect(screen.getByText(t("admin.ops.comms"))).toBeVisible();
    expect(screen.getByText(t("admin.ops.digestInterval"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-digest-interval")).toHaveValue("24");
    expect(screen.getByText(t("admin.ops.reminderLead"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-reminder-lead")).toHaveValue("12");

    expect(screen.getByText(t("admin.ops.queues"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-open-queues")).toHaveTextContent(
      t("admin.ops.queues.open"),
    );
  });

  it("toggles a feature flag with the exact PATCH request", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const toggle = await screen.findByRole("switch", {
      name: "Open registration",
    });
    fireEvent.click(toggle);

    const patch = await waitForRequest(
      server,
      "PATCH",
      "/admin/flags/registration_open",
    );
    expect(patch?.body).toEqual({ enabled: false });
    expect(await screen.findByText(t("admin.ops.saved"))).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Open registration" }),
      ).toHaveAttribute("aria-checked", "false"),
    );
    expect(server.flags[0]?.enabled).toBe(false);
  });

  it("toggles maintenance immediately and saves the message with the full payload", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const switchControl = await screen.findByRole("switch", {
      name: t("admin.ops.maintenance"),
    });
    fireEvent.click(switchControl);

    await waitFor(() => expect(server.ops.maintenanceMode).toBe(true));
    expect(
      await screen.findByText(t("admin.ops.maintenance.on")),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: t("admin.ops.maintenance") }),
    ).toHaveAttribute("aria-checked", "true");

    fireEvent.change(screen.getByTestId("admin-ops-message"), {
      target: { value: "Scheduled maintenance" },
    });
    fireEvent.click(screen.getByTestId("admin-ops-save"));

    await waitFor(() =>
      expect(requestsFor(server, "PUT", "/admin/ops")).toHaveLength(2),
    );
    const puts = requestsFor(server, "PUT", "/admin/ops");
    expect(puts[0]?.body).toEqual({ maintenanceMode: true });
    expect(puts[1]?.body).toEqual(
      opsBody({ maintenanceMessage: "Scheduled maintenance" }),
    );

    expect(await screen.findByText(t("admin.ops.saved"))).toBeVisible();
    expect(server.ops.maintenanceMessage).toBe("Scheduled maintenance");
    expect(screen.getByTestId("admin-ops-message")).toHaveValue(
      "Scheduled maintenance",
    );
    expect(
      screen.getByRole("switch", { name: t("admin.ops.maintenance") }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("saves the per-user rate limit", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const input = await screen.findByTestId("admin-ops-peruser");
    fireEvent.change(input, { target: { value: "250" } });
    fireEvent.click(screen.getByTestId("admin-ops-rate-limit-save"));

    const put = await waitForRequest(server, "PUT", "/admin/ops");
    expect(put?.body).toEqual(opsBody({ perUserRateLimit: 250 }));
    await waitFor(() => expect(server.ops.perUserRateLimit).toBe(250));
    expect(await screen.findByText(t("admin.ops.saved"))).toBeVisible();
    expect(screen.getByTestId("admin-ops-peruser")).toHaveValue("250");
  });

  it("saves the scheduled sweep interval", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const input = await screen.findByTestId("admin-ops-maintenance-interval");
    fireEvent.change(input, { target: { value: "45" } });
    fireEvent.click(screen.getByTestId("admin-ops-schedule-save"));

    const put = await waitForRequest(server, "PUT", "/admin/ops");
    expect(put?.body).toEqual(opsBody({ maintenanceIntervalMinutes: 45 }));
    await waitFor(() => expect(server.ops.maintenanceIntervalMinutes).toBe(45));
    expect(await screen.findByText(t("admin.ops.saved"))).toBeVisible();
  });

  it("saves the digest and due-reminder intervals", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    fireEvent.change(await screen.findByTestId("admin-ops-digest-interval"), {
      target: { value: "24" },
    });
    fireEvent.change(screen.getByTestId("admin-ops-reminder-lead"), {
      target: { value: "6" },
    });
    fireEvent.click(screen.getByTestId("admin-ops-comms-save"));

    const put = await waitForRequest(server, "PUT", "/admin/ops");
    expect(put?.body).toEqual(
      opsBody({ digestIntervalHours: 24, reminderLeadHours: 6 }),
    );
    await waitFor(() => {
      expect(server.ops.digestIntervalHours).toBe(24);
      expect(server.ops.reminderLeadHours).toBe(6);
    });
    expect(await screen.findByText(t("admin.ops.saved"))).toBeVisible();
  });

  it("marks a retention preset dirty, saves it and refreshes the counts", async () => {
    const server = new FakeAdminServer();
    server.retentionDeletedAges = [40, 100, 200];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const counts = await screen.findByTestId("admin-ops-retention-counts");
    expect(counts).toHaveTextContent(
      t("admin.ops.retention.purgeable", {
        cards: 3,
        comments: 0,
        attachments: 0,
        columns: 0,
      }),
    );

    fireEvent.click(screen.getByTestId("admin-ops-retention-preset-90"));

    expect(screen.getByTestId("admin-ops-retention")).toHaveValue("90");
    expect(screen.getByTestId("admin-ops-retention-dirty")).toHaveTextContent(
      t("admin.ops.retention.draftHint", { days: 90 }),
    );

    fireEvent.click(screen.getByTestId("admin-ops-retention-save"));

    const put = await waitForRequest(server, "PUT", "/admin/ops");
    expect(put?.body).toEqual(opsBody({ retentionDays: 90 }));
    await waitFor(() => expect(server.ops.retentionDays).toBe(90));
    await waitFor(() =>
      expect(screen.queryByTestId("admin-ops-retention-dirty")).toBeNull(),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("admin-ops-retention-counts"),
      ).toHaveTextContent(
        t("admin.ops.retention.purgeable", {
          cards: 2,
          comments: 0,
          attachments: 0,
          columns: 0,
        }),
      ),
    );
    expect(await screen.findByText(t("admin.ops.saved"))).toBeVisible();
  });

  it("rejects retention windows outside 1..3650 and blocks every save and purge", async () => {
    const server = new FakeAdminServer();
    server.ops = { ...server.ops, retentionDays: 90 };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const input = await screen.findByTestId("admin-ops-retention");
    expect(input).toHaveValue("90");

    fireEvent.change(input, { target: { value: "0" } });

    const invalid = screen.getByTestId("admin-ops-retention-invalid");
    expect(invalid).toHaveTextContent(t("admin.ops.retention.invalid"));
    expect(invalid).toHaveAttribute("role", "alert");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute(
      "aria-describedby",
      "admin-ops-retention-invalid",
    );
    for (const testId of [
      "admin-ops-save",
      "admin-ops-rate-limit-save",
      "admin-ops-retention-save",
      "admin-ops-schedule-save",
      "admin-ops-comms-save",
      "admin-ops-purge",
    ]) {
      expect(screen.getByTestId(testId)).toBeDisabled();
    }

    fireEvent.click(screen.getByTestId("admin-ops-retention-save"));
    expect(requestsFor(server, "PUT", "/admin/ops")).toHaveLength(0);

    fireEvent.change(input, { target: { value: "3651" } });
    expect(screen.getByTestId("admin-ops-retention-invalid")).toBeVisible();
    expect(screen.getByTestId("admin-ops-retention-save")).toBeDisabled();

    fireEvent.change(input, { target: { value: "3650" } });
    expect(screen.queryByTestId("admin-ops-retention-invalid")).toBeNull();
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(screen.getByTestId("admin-ops-retention-save")).toBeEnabled();
    expect(requestsFor(server, "PUT", "/admin/ops")).toHaveLength(0);
  });

  it("treats an empty retention field as the 30-day default, not a validation error", async () => {
    const server = new FakeAdminServer();
    server.ops = { ...server.ops, retentionDays: 90 };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const input = await screen.findByTestId("admin-ops-retention");
    await waitFor(() => expect(input).toHaveValue("90"));

    fireEvent.change(input, { target: { value: "" } });

    // Empty is the documented "use the backend default (30 days)" state.
    expect(screen.queryByTestId("admin-ops-retention-invalid")).toBeNull();
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(screen.getByTestId("admin-ops-retention-save")).toBeEnabled();
    expect(screen.getByTestId("admin-ops-retention-dirty")).toHaveTextContent(
      t("admin.ops.retention.draftHint", { days: 30 }),
    );

    fireEvent.click(screen.getByTestId("admin-ops-retention-save"));

    const put = await waitForRequest(server, "PUT", "/admin/ops");
    expect(put?.body).toEqual(opsBody({ retentionDays: null }));
    await waitFor(() => expect(server.ops.retentionDays).toBeNull());
    await waitFor(() =>
      expect(screen.queryByTestId("admin-ops-retention-dirty")).toBeNull(),
    );
  });

  it("shows the retention error state and recovers on retry", async () => {
    const server = new FakeAdminServer();
    server.failNext = ["/admin/retention"];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const error = await screen.findByTestId("admin-ops-retention-error");
    expect(error).toHaveTextContent(t("admin.ops.retention.loadError"));
    expect(within(error).getByRole("alert")).toHaveTextContent(
      t("admin.ops.retention.loadError"),
    );
    expect(screen.queryByTestId("admin-ops-retention-counts")).toBeNull();
    expect(screen.getByTestId("admin-ops-purge")).toBeDisabled();

    fireEvent.click(within(error).getByTestId("admin-ops-retention-retry"));

    await waitFor(() =>
      expect(screen.getByTestId("admin-ops-retention-counts")).toBeVisible(),
    );
    expect(screen.queryByTestId("admin-ops-retention-error")).toBeNull();
    expect(screen.getByTestId("admin-ops-purge")).toBeEnabled();

    const retentionRequests = server.requests.filter(
      (request) => request.path === "/admin/retention",
    );
    expect(retentionRequests).toHaveLength(2);
    for (const request of retentionRequests) {
      expect(request.query.get("retentionDays")).toBe("30");
    }
  });

  it("shows a loading state while the current retention window is being counted", async () => {
    const server = new FakeAdminServer();
    server.retentionDeletedAges = [40, 100, 200];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    await screen.findByTestId("admin-ops-retention-counts");

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.holds = [{ match: "/admin/retention", promise: gate }];

    fireEvent.change(screen.getByTestId("admin-ops-retention"), {
      target: { value: "90" },
    });

    const loading = await screen.findByTestId("admin-ops-retention-loading");
    expect(loading).toHaveAttribute("aria-busy", "true");
    await waitFor(() =>
      expect(
        server.requests.some(
          (request) =>
            request.path === "/admin/retention" &&
            request.query.get("retentionDays") === "90",
        ),
      ).toBe(true),
    );

    await act(async () => {
      release?.();
    });

    await waitFor(() =>
      expect(
        screen.getByTestId("admin-ops-retention-counts"),
      ).toHaveTextContent(
        t("admin.ops.retention.purgeable", {
          cards: 2,
          comments: 0,
          attachments: 0,
          columns: 0,
        }),
      ),
    );
    expect(screen.queryByTestId("admin-ops-retention-loading")).toBeNull();
  });

  it("purges the visible draft window only after confirmation and reports the affected count", async () => {
    const server = new FakeAdminServer();
    server.ops = { ...server.ops, retentionDays: 30 };
    server.retentionDeletedAges = [40, 100, 200];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const counts = await screen.findByTestId("admin-ops-retention-counts");
    expect(counts).toHaveTextContent(
      t("admin.ops.retention.purgeable", {
        cards: 3,
        comments: 0,
        attachments: 0,
        columns: 0,
      }),
    );

    // A dirty 90-day draft: Purge must use what the owner sees, not the saved
    // 30-day default.
    fireEvent.change(screen.getByTestId("admin-ops-retention"), {
      target: { value: "90" },
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("admin-ops-retention-counts"),
      ).toHaveTextContent(
        t("admin.ops.retention.purgeable", {
          cards: 2,
          comments: 0,
          attachments: 0,
          columns: 0,
        }),
      ),
    );
    await screen.findByTestId("admin-ops-retention-dirty");
    expect(screen.getByTestId("admin-ops-purge")).toBeEnabled();

    fireEvent.click(screen.getByTestId("admin-ops-purge"));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(t("admin.ops.retention.confirm.title")),
    ).toBeVisible();
    expect(
      within(dialog).getByText(
        t("admin.ops.retention.confirm.body", { days: 90 }),
      ),
    ).toBeVisible();

    fireEvent.click(
      within(dialog).getByRole("button", { name: t("admin.common.cancel") }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requestsFor(server, "POST", "/admin/retention/purge")).toHaveLength(
      0,
    );

    fireEvent.click(screen.getByTestId("admin-ops-purge"));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByTestId("admin-confirm-accept"));

    const purge = await waitForRequest(
      server,
      "POST",
      "/admin/retention/purge",
    );
    expect(purge?.body).toEqual({ retentionDays: 90 });
    expect(
      await screen.findByText(t("admin.ops.retention.purged", { count: 2 })),
    ).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.ops.retentionDays).toBe(30);
    expect(requestsFor(server, "PUT", "/admin/ops")).toHaveLength(0);
    await waitFor(() =>
      expect(
        screen.getByTestId("admin-ops-retention-counts"),
      ).toHaveTextContent(
        t("admin.ops.retention.purgeable", {
          cards: 0,
          comments: 0,
          attachments: 0,
          columns: 0,
        }),
      ),
    );
  });

  it("runs the sweeps now and reports the removed rows", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    fireEvent.click(await screen.findByTestId("admin-ops-run-sweeps"));

    const run = await waitForRequest(server, "POST", "/admin/maintenance/run");
    expect(run?.body).toEqual({ job: "all" });
    expect(
      await screen.findByText(t("admin.ops.runNow.done", { count: 2 })),
    ).toBeVisible();
    expect(screen.queryByText(t("admin.ops.runNow.queued"))).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("admin-ops-run-sweeps")).toBeEnabled(),
    );
  });

  it("reports a queued sweep without claiming rows were removed", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", fetchWithQueuedSweeps(server));
    renderOps();

    fireEvent.click(await screen.findByTestId("admin-ops-run-sweeps"));

    const run = await waitForRequest(server, "POST", "/admin/maintenance/run");
    expect(run?.body).toEqual({ job: "all" });
    expect(await screen.findByText(t("admin.ops.runNow.queued"))).toBeVisible();
    expect(
      screen.queryByText(t("admin.ops.runNow.done", { count: 2 })),
    ).toBeNull();
  });

  it("requests a queue ticket and opens the dashboard in a new tab", async () => {
    const server = new FakeAdminServer();
    server.ops = { ...server.ops, queuesDashboard: true };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    const button = await screen.findByTestId("admin-ops-open-queues");
    expect(button).toHaveTextContent(t("admin.ops.queues.open"));
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    fireEvent.click(button);

    const ticket = await waitForRequest(server, "POST", "/admin/queue-ticket");
    expect(ticket?.body).toEqual({});
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    expect(openSpy).toHaveBeenCalledWith(
      `${window.location.origin}/api/v1/admin/queues`,
      "_blank",
      "noopener,noreferrer",
    );
    await waitFor(() =>
      expect(screen.getByTestId("admin-ops-open-queues")).toHaveTextContent(
        t("admin.ops.queues.open"),
      ),
    );
    openSpy.mockRestore();
  });

  it("surfaces an ops save failure and never reports success", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    await screen.findByRole("heading", { name: t("admin.ops.title") });
    server.failNext = ["/admin/ops"];

    fireEvent.change(screen.getByTestId("admin-ops-message"), {
      target: { value: "Not saved" },
    });
    fireEvent.click(screen.getByTestId("admin-ops-save"));

    const error = await screen.findByText(t("admin.common.actionFailed"));
    expect(error.closest('[data-testid="toast"]')).toHaveAttribute(
      "data-variant",
      "error",
    );
    expect(screen.queryByText(t("admin.ops.saved"))).toBeNull();
    expect(server.ops.maintenanceMessage).toBeNull();
    const put = requestsFor(server, "PUT", "/admin/ops")[0];
    expect(put?.body).toEqual(opsBody({ maintenanceMessage: "Not saved" }));
    expect(screen.getByTestId("admin-ops-message")).toHaveValue("Not saved");
    await waitFor(() =>
      expect(screen.getByTestId("admin-ops-save")).toBeEnabled(),
    );
  });

  it("keeps the purge dialog open and reports a purge failure", async () => {
    const server = new FakeAdminServer();
    server.retentionDeletedAges = [40, 100];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderOps();

    await screen.findByTestId("admin-ops-retention-counts");
    server.failNextStatuses = [
      {
        path: "/admin/retention/purge",
        status: 500,
        body: { message: "boom" },
      },
    ];

    fireEvent.click(screen.getByTestId("admin-ops-purge"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("admin-confirm-accept"));

    const error = await screen.findByText(t("admin.common.actionFailed"));
    expect(error.closest('[data-testid="toast"]')).toHaveAttribute(
      "data-variant",
      "error",
    );
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(
      screen.queryByText(t("admin.ops.retention.purged", { count: 2 })),
    ).toBeNull();
    expect(server.retentionDeletedAges).toEqual([40, 100]);
    const purge = await waitForRequest(
      server,
      "POST",
      "/admin/retention/purge",
    );
    expect(purge?.body).toEqual({ retentionDays: 30 });
    await waitFor(() =>
      expect(screen.getByTestId("admin-confirm-accept")).toBeEnabled(),
    );
  });

  it("renders the Ops panel in Russian", async () => {
    const server = new FakeAdminServer();
    server.ops = { ...server.ops, queuesDashboard: true };
    server.failNext = ["/admin/retention"];
    vi.stubGlobal("fetch", server.fetchImpl);

    // Mirror a persisted Russian choice, then load the lazy catalog before the
    // singleton is used by the provider (the detector runs at module import).
    localStorage.setItem("janosik-lang", "ru");
    await act(async () => {
      expect(await ensureLocale("ru")).toBe(true);
      await defaultI18n.changeLanguage("ru");
    });

    renderOps();

    expect(
      await screen.findByRole("heading", { name: ru("admin.ops.title") }),
    ).toBeVisible();
    expect(screen.getByText(ru("admin.ops.subtitle"))).toBeVisible();
    for (const key of [
      "admin.ops.flags",
      "admin.ops.maintenance",
      "admin.ops.rateLimit",
      "admin.ops.retention",
      "admin.ops.schedule",
      "admin.ops.comms",
      "admin.ops.queues",
    ] as const) {
      expect(screen.getByText(ru(key))).toBeVisible();
    }
    for (const key of [
      "admin.ops.maintenanceMessage",
      "admin.ops.perUserLimit",
      "admin.ops.retentionDays",
      "admin.ops.maintenanceInterval",
      "admin.ops.digestInterval",
      "admin.ops.reminderLead",
    ] as const) {
      expect(screen.getByText(ru(key))).toBeVisible();
    }
    expect(screen.getByTestId("admin-ops-save")).toHaveTextContent(
      ru("admin.common.save"),
    );
    expect(screen.getByTestId("admin-ops-retention-save")).toHaveTextContent(
      ru("admin.common.save"),
    );
    expect(screen.getByTestId("admin-ops-purge")).toHaveTextContent(
      ru("admin.ops.retention.purge"),
    );
    expect(screen.getByTestId("admin-ops-run-sweeps")).toHaveTextContent(
      ru("admin.ops.runNow"),
    );
    expect(screen.getByTestId("admin-ops-open-queues")).toHaveTextContent(
      ru("admin.ops.queues.open"),
    );

    const error = await screen.findByTestId("admin-ops-retention-error");
    expect(error).toHaveTextContent(ru("admin.ops.retention.loadError"));
    expect(
      within(error).getByRole("button", { name: ru("admin.common.retry") }),
    ).toBeVisible();
  });
});
