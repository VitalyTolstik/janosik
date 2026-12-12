import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { I18nProvider } from "@/i18n";
import { defaultI18n, ensureLocale } from "@/i18n/i18n";
import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { adminApi } from "./admin-client";
import AdminApp from "./AdminApp";
import { adminMessage } from "./admin-i18n";
import { FakeAdminServer } from "./test/fake-admin-server";

/**
 * Email service page (TASK-52) against the in-memory fake admin API:
 * bootstrap status, preset switching, the owner save flow and the probe.
 */

const t = (
  key: Parameters<typeof adminMessage>[0],
  params?: Record<string, string | number>,
) => adminMessage(key, "en", params);

function renderEmailSettings(i18n = defaultI18n) {
  return render(
    <ThemeProvider>
      <I18nProvider i18n={i18n}>
        <ToastProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/email"]}>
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

async function submitProbe() {
  fireEvent.change(await screen.findByTestId("admin-email-test-to"), {
    target: { value: "owner@example.com" },
  });
  fireEvent.click(screen.getByTestId("admin-email-test-send"));
}

beforeEach(() => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("EmailSettingsPage", () => {
  it("renders the bootstrap status and every provider preset", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    expect(
      await screen.findByText(t("admin.email.status.unconfigured")),
    ).toBeTruthy();
    for (const id of [
      "gmail",
      "yandex",
      "mailru",
      "brevo",
      "sendgrid",
      "custom",
      "mailpit",
    ]) {
      expect(screen.getByTestId(`admin-email-preset-${id}`)).toBeTruthy();
    }
  });

  it("keeps the shared notification region top-right inside the admin shell", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();
    await screen.findByText(t("admin.email.status.unconfigured"));

    const region = screen.getByRole("region", { name: "Notifications" });
    expect(region.className).toContain("z-[60]");
    expect(region.className).toContain("janosik-toast-region");
    expect(region.style.top).toContain("var(--janosik-toast-top-base");
  });

  it("saving with the sandbox preset needs no credentials and shows the local inbox", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await screen.findByText(t("admin.email.status.unconfigured"));
    fireEvent.click(screen.getByTestId("admin-email-preset-mailpit"));
    // The sandbox needs no credentials: no username field, save is enabled.
    expect(screen.queryByTestId("admin-email-username")).toBeNull();
    const save = screen.getByTestId("admin-email-save") as HTMLButtonElement;
    expect(save.disabled).toBe(false);

    fireEvent.click(save);

    const inbox = await screen.findByTestId("admin-email-webviewer");
    const link = inbox.querySelector("a") as HTMLAnchorElement;
    expect(link.href).toContain("localhost:8025");
    expect(server.emailSettings).toMatchObject({
      provider: "mailpit",
      username: "",
      enabled: false,
      active: false,
    });
  });

  it("switching to a preset fills its connection settings and saving activates delivery", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await screen.findByText(t("admin.email.status.unconfigured"));
    fireEvent.click(screen.getByTestId("admin-email-preset-gmail"));
    expect(
      (screen.getByTestId("admin-email-username") as HTMLInputElement)
        .placeholder,
    ).toBe("you@gmail.com");

    fireEvent.change(screen.getByTestId("admin-email-from"), {
      target: { value: "Janosik <no-reply@example.com>" },
    });
    fireEvent.change(screen.getByTestId("admin-email-username"), {
      target: { value: "you@gmail.com" },
    });
    fireEvent.change(screen.getByTestId("admin-email-password"), {
      target: { value: "sixteen-char-app-password" },
    });
    fireEvent.click(screen.getByTestId("admin-email-enabled"));
    fireEvent.click(screen.getByTestId("admin-email-save"));

    await screen.findByText(
      t("admin.email.status.on")
        .replace("{provider}", "Gmail")
        .replace("{host}", "smtp.gmail.com")
        .replace("{port}", "465"),
    );

    const put = [...server.requests]
      .reverse()
      .find(
        (request) =>
          request.method === "PUT" && request.path === "/admin/email-settings",
      );
    expect(put?.body).toMatchObject({
      provider: "gmail",
      username: "you@gmail.com",
      password: "sixteen-char-app-password",
      enabled: true,
    });
    expect(server.emailSettings.active).toBe(true);
    expect(server.emailSettings.hasPassword).toBe(true);
  });

  it.each([
    ["en", "Delivery is off"],
    ["ru", "Отправка отключена"],
  ] as const)(
    "shows disabled delivery before and after a probe in %s",
    async (lang, off) => {
      await ensureLocale(lang);
      const server = new FakeAdminServer();
      server.emailSettings.source = "db";
      vi.stubGlobal("fetch", server.fetchImpl);
      const view = renderEmailSettings(
        defaultI18n.cloneInstance({ lng: lang }),
      );

      expect(await screen.findByTestId("admin-email-status")).toHaveTextContent(
        off,
      );
      expect(
        screen.getByText(adminMessage("admin.email.test.disabledHint", lang)),
      ).toBeVisible();
      await submitProbe();
      expect(
        await screen.findByTestId("admin-email-test-disabled"),
      ).toHaveTextContent(off);
      expect(
        await screen.findByTestId("admin-email-last-test"),
      ).toHaveTextContent(off);
      expect(screen.queryByTestId("admin-email-test-ok")).toBeNull();
      expect(screen.queryByTestId("admin-email-test-failed")).toBeNull();
      expect(
        screen.queryByText(adminMessage("admin.email.test.ok", lang)),
      ).toBeNull();
      expect(screen.queryByText(/server log|журнал сервера/i)).toBeNull();

      view.unmount();
      renderEmailSettings(defaultI18n.cloneInstance({ lng: lang }));
      expect(
        await screen.findByTestId("admin-email-last-test"),
      ).toHaveTextContent(off);
    },
  );

  it("warns when ordinary delivery remains active while probes are disabled", async () => {
    const server = new FakeAdminServer();
    server.emailSettings = {
      ...server.emailSettings,
      source: "db",
      active: false,
      transportStillActive: true,
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();
    expect(await screen.findByTestId("admin-email-status")).toHaveTextContent(
      t("admin.email.status.transportStillActive"),
    );
  });

  it("does not report a legacy success on a disabled transport", async () => {
    const server = new FakeAdminServer();
    server.emailSettings = {
      ...server.emailSettings,
      source: "db",
      lastTestAt: "2026-09-01T10:00:00Z",
      lastTestOk: true,
    };
    server.emailTestResponse = { ok: true, error: null };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();
    expect(
      await screen.findByTestId("admin-email-last-test"),
    ).toHaveTextContent(t("admin.email.status.off"));

    await submitProbe();
    expect(
      await screen.findByTestId("admin-email-test-disabled"),
    ).toBeVisible();
    expect(screen.queryByText(t("admin.email.test.ok"))).toBeNull();
  });

  it.each([true, false])(
    "preserves the probe result (ok=%s) if another tab disables delivery",
    async (ok) => {
      const server = new FakeAdminServer();
      server.emailSettings = {
        ...server.emailSettings,
        source: "db",
        active: true,
        enabled: true,
      };
      vi.stubGlobal("fetch", server.fetchImpl);
      renderEmailSettings();
      await screen.findByTestId("admin-email-test-to");
      // Simulate a change between submitting the probe and reloading settings.
      const test = vi
        .spyOn(adminApi, "testEmailSettings")
        .mockImplementationOnce(async () => {
          server.emailSettings = {
            ...server.emailSettings,
            active: false,
            enabled: false,
          };
          return { ok, disabled: false, error: ok ? null : "ECONNREFUSED" };
        });
      try {
        await submitProbe();
        await waitFor(() =>
          expect(screen.getByTestId("admin-email-status")).toHaveTextContent(
            t("admin.email.status.off"),
          ),
        );
        expect(
          screen.getByTestId(
            ok ? "admin-email-test-ok" : "admin-email-test-failed",
          ),
        ).toBeVisible();
        expect(screen.queryByTestId("admin-email-test-disabled")).toBeNull();
      } finally {
        test.mockRestore();
      }
    },
  );

  it("shows a recorded SMTP failure even on an inactive replica", async () => {
    const server = new FakeAdminServer();
    server.emailSettings = {
      ...server.emailSettings,
      source: "db",
      enabled: true,
      active: false,
      lastTestAt: "2026-09-01T10:00:00Z",
      lastTestOk: false,
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();
    expect(
      await screen.findByTestId("admin-email-last-test"),
    ).toHaveTextContent(t("admin.email.lastTest.failed"));
  });

  it("honours a suppressed probe even when the saved settings say delivery is on", async () => {
    const server = new FakeAdminServer();
    server.emailSettings = {
      ...server.emailSettings,
      source: "db",
      active: true,
      enabled: true,
    };
    server.emailTestResponse = { ok: false, disabled: true, error: null };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await submitProbe();
    expect(
      await screen.findByTestId("admin-email-test-disabled"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("admin-email-last-test"),
    ).toHaveTextContent(t("admin.email.status.off"));
    expect(screen.queryByTestId("admin-email-test-failed")).toBeNull();
    expect(screen.queryByText(t("admin.email.test.ok"))).toBeNull();
  });

  it("does not invent delivery or a saved probe when SMTP is unconfigured", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await submitProbe();
    expect(
      await screen.findByTestId("admin-email-test-disabled"),
    ).toHaveTextContent(t("admin.email.status.off"));
    expect(screen.queryByTestId("admin-email-last-test")).toBeNull();
    expect(screen.queryByText(t("admin.email.test.ok"))).toBeNull();
    expect(screen.queryByText(/server log/i)).toBeNull();
  });

  it("confirms a successful probe and clears it when delivery is disabled", async () => {
    const server = new FakeAdminServer();
    server.emailSettings = {
      ...server.emailSettings,
      source: "db",
      provider: "mailpit",
      active: true,
      enabled: true,
    };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await submitProbe();
    expect(await screen.findByTestId("admin-email-test-ok")).toBeVisible();
    expect(
      await screen.findByTestId("admin-email-last-test"),
    ).toHaveTextContent(t("admin.email.lastTest.ok"));
    expect(
      within(screen.getByRole("region", { name: "Notifications" })).getByText(
        t("admin.email.test.ok"),
      ),
    ).toBeInTheDocument();
    const probe = [...server.requests]
      .reverse()
      .find((request) => request.path === "/admin/email-settings/test");
    expect(probe?.body).toEqual({ to: "owner@example.com" });

    fireEvent.click(screen.getByTestId("admin-email-enabled"));
    fireEvent.click(screen.getByTestId("admin-email-save"));
    await waitFor(() => {
      expect(screen.getByTestId("admin-email-status")).toHaveTextContent(
        t("admin.email.status.off"),
      );
    });
    expect(screen.queryByTestId("admin-email-last-test")).toBeNull();
    expect(screen.queryByText(t("admin.email.test.ok"))).toBeNull();
  });

  it("shows a real SMTP failure separately from disabled delivery", async () => {
    const server = new FakeAdminServer();
    server.emailSettings = {
      ...server.emailSettings,
      source: "db",
      active: true,
      enabled: true,
    };
    const error = "SMTP connection refused";
    server.emailTestResponse = { ok: false, error };
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await submitProbe();
    expect(
      await screen.findByTestId("admin-email-test-failed"),
    ).toHaveTextContent(error);
    expect(
      await screen.findByTestId("admin-email-last-test"),
    ).toHaveTextContent(t("admin.email.lastTest.failed"));
    expect(screen.queryByTestId("admin-email-test-disabled")).toBeNull();
    expect(screen.queryByText(t("admin.email.test.ok"))).toBeNull();
  });

  it("blocks the probe until the address is a valid email", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await screen.findByText(t("admin.email.status.unconfigured"));
    const send = screen.getByTestId("admin-email-test-send");
    expect((send as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId("admin-email-test-to"), {
      target: { value: "nope" },
    });
    expect(await screen.findByText(t("admin.validation.email"))).toBeTruthy();
    expect((send as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByTestId("admin-email-test-to"), {
      target: { value: "ok@example.com" },
    });
    expect((send as HTMLButtonElement).disabled).toBe(false);
  });

  it("operators see the page read-only", async () => {
    const server = new FakeAdminServer();
    server.sessionRole = "OPERATOR";
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEmailSettings();

    await screen.findByText(t("admin.email.readonly"));
    expect(screen.queryByTestId("admin-email-save")).toBeNull();
    expect(
      (screen.getByTestId("admin-email-test-send") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("admin-email-username") as HTMLInputElement).disabled,
    ).toBe(true);
  });
});
