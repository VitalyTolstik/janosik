import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { formatDate, I18nProvider } from "@/i18n";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { adminApi } from "./admin-client";
import AdminApp from "./AdminApp";
import { adminMessage } from "./admin-i18n";
import { FakeAdminServer } from "./test/fake-admin-server";

type Lang = "en" | "ru";

/**
 * The persisted choice is what the real app boots from; the shared i18next
 * singleton also has to be switched because it initializes once per module.
 */
async function setLanguage(lang: Lang) {
  localStorage.setItem("janosik-lang", lang);
  await ensureLocale(lang);
  await defaultI18n.changeLanguage(lang);
}

function renderSecurityPage() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/security"]}>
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

function toastTexts(): string[] {
  return screen
    .queryAllByTestId("toast")
    .map((toast) => toast.textContent ?? "");
}

async function expectToast(message: string) {
  await waitFor(() => {
    expect(toastTexts().some((text) => text.includes(message))).toBe(true);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
});

describe.each([
  ["en", "IP address not allowed", "Request", "IP unavailable", "Occurrences"],
  ["ru", "IP-адрес запрещён", "Запрос", "IP неизвестен", "Повторений"],
] as const)("security alerts (%s)", (lang, reason, stage, noIp, count) => {
  it("shows localized reasons, stages, addresses and repeated events", async () => {
    await ensureLocale(lang);
    await defaultI18n.changeLanguage(lang);
    const server = new FakeAdminServer();
    server.security.alerts = [
      {
        id: "1",
        action: "admin.login_failed",
        adminEmail: "master@example.com",
        ip: null,
        reason: "ip_not_allowed",
        stage: "request",
        count: 3,
        createdAt: Date.now() - 1000,
        lastOccurredAt: Date.now(),
        detail: "",
      },
      {
        id: "2",
        action: "admin.login_failed",
        adminEmail: "other@example.com",
        ip: "192.0.2.1",
        reason: "wrong_password",
        stage: "login",
        count: 1,
        createdAt: Date.now(),
        lastOccurredAt: Date.now(),
        detail: "",
      },
    ];
    vi.stubGlobal("fetch", server.fetchImpl);
    render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/admin/security"]}>
                <Routes>
                  <Route path="/admin/*" element={<AdminApp />} />
                </Routes>
              </MemoryRouter>
            </TooltipProvider>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.getByText(stage)).toBeTruthy();
    expect(screen.getByText(noIp)).toBeTruthy();
    expect(screen.getByText("192.0.2.1")).toBeTruthy();
    expect(screen.getByText(new RegExp(count))).toBeTruthy();
  });
});

describe("2FA replacement staging", () => {
  it("maps a rejected current proof to the invalid-code message", async () => {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      totpEnabled: true,
      alerts: [],
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/admin/security"]}>
                <Routes>
                  <Route path="/admin/*" element={<AdminApp />} />
                </Routes>
              </MemoryRouter>
            </TooltipProvider>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.change(await screen.findByTestId("admin-totp-password"), {
      target: { value: "wrong password" },
    });
    fireEvent.click(screen.getByTestId("admin-totp-replace"));
    expect(await screen.findByText("Invalid code")).toBeTruthy();
    expect(screen.queryByTestId("admin-totp-setup")).toBeNull();
  });

  it("uses the password proof, focuses the setup panel and sends its ticket", async () => {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      totpEnabled: true,
      alerts: [],
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/admin/security"]}>
                <Routes>
                  <Route path="/admin/*" element={<AdminApp />} />
                </Routes>
              </MemoryRouter>
            </TooltipProvider>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.change(await screen.findByTestId("admin-totp-password"), {
      target: { value: "master correct horse battery" },
    });
    fireEvent.click(screen.getByTestId("admin-totp-replace"));
    const setup = await screen.findByTestId("admin-totp-setup");
    expect(setup).toHaveAttribute("aria-live", "polite");
    const code = screen.getByTestId("admin-totp-code");
    await waitFor(() => expect(code).toHaveFocus());

    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("admin-totp-confirm"));
    await waitFor(() =>
      expect(
        server.requests.some(
          (request) =>
            request.path === "/admin/security/totp/verify" &&
            (request.body as { setupToken?: string } | undefined)
              ?.setupToken === "fake-totp-setup-token",
        ),
      ).toBe(true),
    );
  });

  it("keeps Disable 2FA busy until the server answers", async () => {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      totpEnabled: true,
      alerts: [],
    };
    const original = server.fetchImpl;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/admin/security") && init?.method === "PUT") {
        return gate.then(() => original(input, init));
      }
      return original(input, init);
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/admin/security"]}>
                <Routes>
                  <Route path="/admin/*" element={<AdminApp />} />
                </Routes>
              </MemoryRouter>
            </TooltipProvider>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.change(await screen.findByTestId("admin-totp-code"), {
      target: { value: "123456" },
    });
    const disable = screen.getByTestId("admin-totp-disable");
    fireEvent.click(disable);
    expect(disable).toBeDisabled();
    release();
    expect(await screen.findByTestId("admin-totp-enable")).toBeTruthy();
  });

  it("clears the dead setup panel on setup_stale", async () => {
    await ensureLocale("en");
    await defaultI18n.changeLanguage("en");
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      totpEnabled: true,
      alerts: [],
    };
    const original = server.fetchImpl;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/admin/security/totp/verify")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              message: "This enrollment was superseded",
              code: "setup_stale",
            }),
            {
              status: 409,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
      }
      return original(input, init);
    });
    render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/admin/security"]}>
                <Routes>
                  <Route path="/admin/*" element={<AdminApp />} />
                </Routes>
              </MemoryRouter>
            </TooltipProvider>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    fireEvent.change(await screen.findByTestId("admin-totp-password"), {
      target: { value: "master correct horse battery" },
    });
    fireEvent.click(screen.getByTestId("admin-totp-replace"));
    await screen.findByTestId("admin-totp-setup");
    fireEvent.change(screen.getByTestId("admin-totp-code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByTestId("admin-totp-confirm"));

    expect(
      await screen.findByText(
        "This enrollment was superseded by a newer security change — start again",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("admin-totp-setup")).toBeNull();
  });
});

describe.each(["en", "ru"] as const)("security page copy (%s)", (lang) => {
  it("renders the headings, controls and empty alerts state in the selected language", async () => {
    await setLanguage(lang);
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    expect(await screen.findByTestId("admin-security-scope")).toHaveTextContent(
      adminMessage("admin.security.scope", lang),
    );
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: adminMessage("admin.security.title", lang),
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: adminMessage("admin.security.totp", lang),
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: adminMessage("admin.security.totp.enable", lang),
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: adminMessage("admin.security.ip", lang),
      }),
    ).toBeTruthy();
    expect(
      screen.getByText(adminMessage("admin.security.ip.hint", lang)),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: adminMessage("admin.common.save", lang),
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: adminMessage("admin.security.alerts", lang),
      }),
    ).toBeTruthy();
    expect(
      screen.getByText(adminMessage("admin.security.alert.window", lang)),
    ).toBeTruthy();
    expect(
      screen.getByText(adminMessage("admin.security.alerts.empty", lang)),
    ).toBeTruthy();
    expect(screen.getByTestId("admin-totp-status")).toHaveTextContent(
      adminMessage("admin.observability.off", lang),
    );
  });
});

describe("2FA first-time enrollment", () => {
  it("stages the secret, verifies the code and reloads the enabled state", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    expect(await screen.findByTestId("admin-totp-status")).toHaveTextContent(
      adminMessage("admin.observability.off", "en"),
    );
    fireEvent.click(screen.getByTestId("admin-totp-enable"));

    const setup = await screen.findByTestId("admin-totp-setup");
    expect(setup).toHaveTextContent(
      adminMessage("admin.security.totp.hint", "en"),
    );
    expect(screen.getByTestId("admin-totp-secret")).toHaveTextContent(
      server.totpSecret,
    );

    const setupCalls = server.requests.filter(
      (request) =>
        request.method === "POST" && request.path === "/admin/security/totp",
    );
    expect(setupCalls).toHaveLength(1);
    expect(setupCalls[0].body).toEqual({});

    const confirm = screen.getByTestId("admin-totp-confirm");
    expect(confirm).toBeDisabled();
    const code = screen.getByTestId("admin-totp-code");
    fireEvent.change(code, { target: { value: "12345" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(code, { target: { value: "123456" } });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(screen.getByTestId("admin-totp-status")).toHaveTextContent(
        adminMessage("admin.observability.on", "en"),
      ),
    );
    await expectToast(adminMessage("admin.security.totp.enabled", "en"));
    expect(server.security.totpEnabled).toBe(true);
    expect(screen.queryByTestId("admin-totp-setup")).toBeNull();
    expect(screen.getByTestId("admin-totp-disable")).toBeTruthy();

    const verifyCalls = server.requests.filter(
      (request) =>
        request.method === "POST" &&
        request.path === "/admin/security/totp/verify",
    );
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0].body).toEqual({
      code: "123456",
      setupToken: "fake-totp-setup-token",
    });
    const reloads = server.requests.filter(
      (request) =>
        request.method === "GET" && request.path === "/admin/security",
    );
    expect(reloads).toHaveLength(2);
  });

  it("leaves the page off and usable when staging the secret fails", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.failNext = ["/admin/security/totp"];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    fireEvent.click(await screen.findByTestId("admin-totp-enable"));

    await expectToast(adminMessage("admin.common.actionFailed", "en"));
    expect(screen.queryByTestId("admin-totp-setup")).toBeNull();
    expect(screen.getByTestId("admin-totp-status")).toHaveTextContent(
      adminMessage("admin.observability.off", "en"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("admin-totp-enable")).not.toBeDisabled(),
    );
    expect(server.security.totpEnabled).toBe(false);
  });
});

describe.each(["en", "ru"] as const)("2FA verification errors (%s)", (lang) => {
  it("keeps the staged secret after a wrong code and accepts a retry", async () => {
    await setLanguage(lang);
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    fireEvent.click(await screen.findByTestId("admin-totp-enable"));
    await screen.findByTestId("admin-totp-setup");
    const code = screen.getByTestId("admin-totp-code");
    fireEvent.change(code, { target: { value: "000000" } });
    fireEvent.click(screen.getByTestId("admin-totp-confirm"));

    await expectToast(adminMessage("admin.security.totp.invalid", lang));
    expect(screen.getByTestId("admin-totp-setup")).toBeTruthy();
    expect(screen.getByTestId("admin-totp-secret")).toHaveTextContent(
      server.totpSecret,
    );
    expect(code).toHaveValue("000000");

    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("admin-totp-confirm"));
    await expectToast(adminMessage("admin.security.totp.enabled", lang));
    await waitFor(() =>
      expect(screen.getByTestId("admin-totp-status")).toHaveTextContent(
        adminMessage("admin.observability.on", lang),
      ),
    );

    // AdminApiClient treats every 401 as a dead session, refreshes and
    // replays the request. The fake answers a wrong code with 401, so that
    // attempt is sent twice before the successful retry (reported upstream).
    const verifyCalls = server.requests.filter(
      (request) =>
        request.method === "POST" &&
        request.path === "/admin/security/totp/verify",
    );
    expect(verifyCalls.map((request) => request.body)).toEqual([
      { code: "000000", setupToken: "fake-totp-setup-token" },
      { code: "000000", setupToken: "fake-totp-setup-token" },
      { code: "123456", setupToken: "fake-totp-setup-token" },
    ]);
  });
});

describe("2FA disable", () => {
  it("disables with the current code and sends only the expected payload", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.security = { ...server.security, totpEnabled: true, alerts: [] };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    fireEvent.change(await screen.findByTestId("admin-totp-code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByTestId("admin-totp-disable"));

    await waitFor(() => expect(server.security.totpEnabled).toBe(false));
    await expectToast(adminMessage("admin.security.totp.disabled", "en"));
    expect(screen.getByTestId("admin-totp-status")).toHaveTextContent(
      adminMessage("admin.observability.off", "en"),
    );
    expect(screen.getByTestId("admin-totp-enable")).toBeTruthy();
    expect(screen.queryByTestId("admin-totp-code")).toBeNull();

    const puts = server.requests.filter(
      (request) =>
        request.method === "PUT" && request.path === "/admin/security",
    );
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toEqual({
      totpEnabled: false,
      totpCode: "123456",
    });
  });

  it("does not flip the enabled UI when the server rejects the request", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.security = { ...server.security, totpEnabled: true, alerts: [] };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    fireEvent.change(await screen.findByTestId("admin-totp-code"), {
      target: { value: "123456" },
    });
    // Disable maps every failure to the invalid-code copy, including a 5xx.
    server.failNextStatuses.push({
      path: "/admin/security",
      status: 500,
      body: { message: "boom" },
    });
    const disable = screen.getByTestId("admin-totp-disable");
    fireEvent.click(disable);

    await expectToast(adminMessage("admin.security.totp.invalid", "en"));
    expect(server.security.totpEnabled).toBe(true);
    expect(screen.getByTestId("admin-totp-status")).toHaveTextContent(
      adminMessage("admin.observability.on", "en"),
    );
    await waitFor(() => expect(disable).not.toBeDisabled());
    expect(screen.getByTestId("admin-totp-code")).toHaveValue("123456");
  });
});

describe("IP allowlist", () => {
  it("prefills the saved entries and saves additions and the cleared list", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      ipAllowlist: "203.0.113.7, 10.0.0.0/8",
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    const input = (await screen.findByTestId(
      "admin-ip-allowlist",
    )) as HTMLInputElement;
    expect(input.value).toBe("203.0.113.7, 10.0.0.0/8");

    const added = "203.0.113.7, 10.0.0.0/8, 192.0.2.10";
    fireEvent.change(input, { target: { value: added } });
    fireEvent.click(screen.getByTestId("admin-ip-save"));
    await waitFor(() => expect(server.security.ipAllowlist).toBe(added));
    await expectToast(adminMessage("admin.common.save", "en"));
    await waitFor(() =>
      expect(screen.getByTestId("admin-ip-save")).not.toBeDisabled(),
    );
    expect(input.value).toBe(added);

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("admin-ip-save"));
    await waitFor(() => expect(server.security.ipAllowlist).toBeNull());

    const puts = server.requests.filter(
      (request) =>
        request.method === "PUT" && request.path === "/admin/security",
    );
    expect(puts.map((request) => request.body)).toEqual([
      { ipAllowlist: added },
      { ipAllowlist: null },
    ]);
  });

  it("shows the server's invalid-entry error and never reports success", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.security = { ...server.security, ipAllowlist: "203.0.113.7" };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    const input = (await screen.findByTestId(
      "admin-ip-allowlist",
    )) as HTMLInputElement;
    const invalid = "10.0.0.0/33";
    server.failNextStatuses.push({
      path: "/admin/security",
      status: 400,
      body: { message: "Invalid CIDR: 10.0.0.0/33" },
    });
    fireEvent.change(input, { target: { value: invalid } });
    fireEvent.click(screen.getByTestId("admin-ip-save"));

    await expectToast("Invalid CIDR: 10.0.0.0/33");
    expect(server.security.ipAllowlist).toBe("203.0.113.7");
    expect(input.value).toBe(invalid);
    expect(
      toastTexts().some((text) =>
        text.includes(adminMessage("admin.common.save", "en")),
      ),
    ).toBe(false);
    const puts = server.requests.filter(
      (request) =>
        request.method === "PUT" && request.path === "/admin/security",
    );
    expect(puts.map((request) => request.body)).toEqual([
      { ipAllowlist: invalid },
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("admin-ip-save")).not.toBeDisabled(),
    );
  });

  it("requires the caller's current address and keeps the saved value", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.callerIp = "203.0.113.7";
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    const input = (await screen.findByTestId(
      "admin-ip-allowlist",
    )) as HTMLInputElement;
    const attempted = "10.0.0.0/8";
    fireEvent.change(input, { target: { value: attempted } });
    fireEvent.click(screen.getByTestId("admin-ip-save"));

    await expectToast(
      "The allowlist must include your current address (203.0.113.7)",
    );
    expect(server.security.ipAllowlist).toBeNull();
    expect(input.value).toBe(attempted);
    expect(
      toastTexts().some((text) =>
        text.includes(adminMessage("admin.common.save", "en")),
      ),
    ).toBe(false);
    const puts = server.requests.filter(
      (request) =>
        request.method === "PUT" && request.path === "/admin/security",
    );
    expect(puts.map((request) => request.body)).toEqual([
      { ipAllowlist: attempted },
    ]);
  });

  it("keeps the saved value and surfaces a generic API failure", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    server.security = { ...server.security, ipAllowlist: "203.0.113.7" };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    const input = (await screen.findByTestId(
      "admin-ip-allowlist",
    )) as HTMLInputElement;
    server.failNext = ["/admin/security"];
    fireEvent.change(input, { target: { value: "192.0.2.10" } });
    fireEvent.click(screen.getByTestId("admin-ip-save"));

    await expectToast(adminMessage("admin.common.actionFailed", "en"));
    expect(server.security.ipAllowlist).toBe("203.0.113.7");
    expect(input.value).toBe("192.0.2.10");
    expect(
      toastTexts().some((text) =>
        text.includes(adminMessage("admin.common.save", "en")),
      ),
    ).toBe(false);
    await waitFor(() =>
      expect(screen.getByTestId("admin-ip-save")).not.toBeDisabled(),
    );
  });
});

describe("alerts feed", () => {
  it("renders the empty state without a rows container", async () => {
    await setLanguage("en");
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    expect(
      await screen.findByText(
        adminMessage("admin.security.alerts.empty", "en"),
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("admin-security-alerts")).toBeNull();
    expect(screen.queryAllByTestId("admin-security-alert")).toHaveLength(0);
  });

  it("renders severity, occurrence counts and timestamps for populated alerts", async () => {
    await setLanguage("en");
    const createdAt = Date.UTC(2026, 0, 2, 9, 15);
    const lastOccurredAt = Date.UTC(2026, 0, 2, 10, 45);
    const later = Date.UTC(2026, 0, 2, 11, 5);
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      alerts: [
        {
          id: "alert-locked",
          action: "admin.login_locked",
          adminEmail: "master@example.com",
          ip: "198.51.100.9",
          reason: "locked",
          stage: "login",
          count: 4,
          createdAt,
          lastOccurredAt,
          detail: "",
        },
        {
          id: "alert-unknown",
          action: "admin.login_failed",
          adminEmail: "",
          ip: null,
          reason: "unknown",
          stage: "refresh",
          count: 1,
          createdAt: later,
          lastOccurredAt: later,
          detail: "",
        },
      ],
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    const rows = await screen.findAllByTestId("admin-security-alert");
    expect(rows).toHaveLength(2);

    const lockedBadge = within(rows[0]).getByText(
      adminMessage("admin.security.alert.locked", "en"),
    );
    expect(lockedBadge.className).toContain("bg-danger/10");
    expect(rows[0]).toHaveTextContent("master@example.com");
    expect(rows[0]).toHaveTextContent("198.51.100.9");
    expect(rows[0]).toHaveTextContent(
      `${adminMessage("admin.security.alert.count", "en")}: 4`,
    );
    expect(rows[0]).toHaveTextContent(formatDate(createdAt, "en", true));
    expect(rows[0]).toHaveTextContent(formatDate(lastOccurredAt, "en", true));

    const failedBadge = within(rows[1]).getByText(
      adminMessage("admin.security.alert.unknown", "en"),
    );
    expect(failedBadge.className).toContain("bg-warning/10");
    expect(rows[1]).toHaveTextContent(
      adminMessage("admin.security.alert.noAccount", "en"),
    );
    expect(rows[1]).toHaveTextContent(
      adminMessage("admin.security.alert.noIp", "en"),
    );
    expect(rows[1]).not.toHaveTextContent(
      adminMessage("admin.security.alert.count", "en"),
    );
    expect(rows[1]).toHaveTextContent(formatDate(later, "en", true));
  });

  it("renders populated alerts in Russian with localized severity and counts", async () => {
    await setLanguage("ru");
    const createdAt = Date.UTC(2026, 1, 3, 8, 5);
    const lastOccurredAt = Date.UTC(2026, 1, 3, 8, 35);
    const server = new FakeAdminServer();
    server.security = {
      ...server.security,
      alerts: [
        {
          id: "alert-disabled",
          action: "admin.login_locked",
          adminEmail: "ops@example.com",
          ip: "198.51.100.7",
          reason: "disabled",
          stage: "refresh",
          count: 2,
          createdAt,
          lastOccurredAt,
          detail: "",
        },
      ],
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderSecurityPage();

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: adminMessage("admin.security.alerts", "ru"),
      }),
    ).toBeTruthy();
    expect(
      screen.getByText(adminMessage("admin.security.alert.window", "ru")),
    ).toBeTruthy();
    const row = await screen.findByTestId("admin-security-alert");
    expect(row).toHaveTextContent(
      adminMessage("admin.security.alert.disabled", "ru"),
    );
    expect(row).toHaveTextContent(
      adminMessage("admin.security.stage.refresh", "ru"),
    );
    expect(row).toHaveTextContent(
      `${adminMessage("admin.security.alert.count", "ru")}: 2`,
    );
    expect(row).toHaveTextContent(formatDate(createdAt, "ru", false));
    expect(row).toHaveTextContent(formatDate(lastOccurredAt, "ru", false));
    const badge = within(row).getByText(
      adminMessage("admin.security.alert.disabled", "ru"),
    );
    expect(badge.className).toContain("bg-danger/10");
  });
});
