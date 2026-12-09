import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { AdminAnnouncementDto } from "@janosik/shared";

import { I18nProvider } from "@/i18n";
import { ToastProvider } from "@/components/Toast";
import { ThemeProvider } from "@/hooks/use-theme";
import { adminApi } from "../admin-client";
import { AnnouncementEditorDialog } from "./AnnouncementEditorDialog";
import { FakeAdminServer } from "../test/fake-admin-server";

function renderEditor(options: {
  announcement?: AdminAnnouncementDto;
  onDone?: () => void;
  readOnly?: boolean;
}) {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <AnnouncementEditorDialog
            announcement={options.announcement}
            readOnly={options.readOnly}
            onClose={() => undefined}
            onDone={options.onDone ?? (() => undefined)}
          />
        </ToastProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

function fillRu(title: string, body: string) {
  fireEvent.click(screen.getByTestId("announcement-tab-ru"));
  fireEvent.change(screen.getByTestId("admin-announcement-title-ru"), {
    target: { value: title },
  });
  fireEvent.change(screen.getByTestId("admin-announcement-body-ru"), {
    target: { value: body },
  });
}

function announcement(
  overrides: Partial<AdminAnnouncementDto> = {},
): AdminAnnouncementDto {
  return {
    id: "ann-1",
    title: "Maintenance",
    body: "Tonight",
    sourceLocale: "en",
    fallbackPolicy: "require_all",
    translations: [
      {
        locale: "en",
        title: "Maintenance",
        body: "Tonight",
        origin: "human",
        translatedFrom: null,
        sourceUpdatedAt: null,
        reviewedAt: 1,
        updatedAt: 1,
        updatedBy: "master@example.com",
      },
      {
        locale: "ru",
        title: "Работы",
        body: "Сегодня",
        origin: "human",
        translatedFrom: "en",
        sourceUpdatedAt: null,
        reviewedAt: 1,
        updatedAt: 1,
        updatedBy: "master@example.com",
      },
    ],
    completeness: { en: true, ru: true },
    level: "info",
    linkUrl: null,
    audience: "all",
    segment: null,
    active: true,
    sendEmail: false,
    emailSentAt: null,
    startsAt: null,
    endsAt: null,
    version: 1,
    createdBy: "master@example.com",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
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

describe("AnnouncementEditorDialog", () => {
  it("blocks strict publication with only RU and allows a draft", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderEditor({});

    fillRu("Плановые работы", "Сервер недоступен");

    const publish = screen.getByTestId(
      "admin-announcement-publish",
    ) as HTMLButtonElement;
    const draft = screen.getByTestId(
      "admin-announcement-save-draft",
    ) as HTMLButtonElement;
    expect(screen.getByTestId("announcement-status-en")).toHaveTextContent(
      "Not filled",
    );
    expect(screen.getByTestId("announcement-status-ru")).toHaveTextContent(
      "Ready",
    );
    expect(publish.disabled).toBe(true);
    expect(draft.disabled).toBe(false);

    fireEvent.click(draft);
    await waitFor(() => expect(server.requests.length).toBeGreaterThan(0));
    const post = server.requests.find(
      (request) =>
        request.method === "POST" && request.path === "/admin/announcements",
    );
    expect(post?.body).toMatchObject({
      active: false,
      sourceLocale: "ru",
      translations: { ru: { title: "Плановые работы" } },
    });
  });

  it("previews the fallback and publishes a single-language announcement", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    const onDone = vi.fn();
    renderEditor({ onDone });

    fillRu("Плановые работы", "Сервер недоступен");
    fireEvent.click(screen.getByTestId("announcement-policy-allow_fallback"));

    expect(
      await screen.findByText(
        "This announcement is available in Russian only.",
      ),
    ).toBeInTheDocument();
    const publish = screen.getByTestId(
      "admin-announcement-publish",
    ) as HTMLButtonElement;
    expect(publish.disabled).toBe(false);

    fireEvent.click(publish);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const post = server.requests.find(
      (request) =>
        request.method === "POST" && request.path === "/admin/announcements",
    );
    expect(post?.body).toMatchObject({
      active: true,
      fallbackPolicy: "allow_fallback",
      sourceLocale: "ru",
    });
    expect(server.announcements[0]?.completeness).toEqual({
      en: false,
      ru: true,
    });
  });

  it("publishes both languages without a fallback notice", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    const onDone = vi.fn();
    renderEditor({ onDone });

    fireEvent.change(screen.getByTestId("admin-announcement-title"), {
      target: { value: "Maintenance" },
    });
    fireEvent.change(screen.getByTestId("admin-announcement-body"), {
      target: { value: "Tonight" },
    });
    fillRu("Плановые работы", "Сегодня");

    expect(
      screen.queryByText("This announcement is available in Russian only."),
    ).toBeNull();
    fireEvent.click(screen.getByTestId("admin-announcement-publish"));

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(server.announcements[0]?.completeness).toEqual({
      en: true,
      ru: true,
    });
  });

  it("edits one language without touching the other", async () => {
    const server = new FakeAdminServer();
    server.announcements = [announcement()];
    vi.stubGlobal("fetch", server.fetchImpl);
    const onDone = vi.fn();
    renderEditor({ announcement: announcement(), onDone });

    fireEvent.click(screen.getByTestId("announcement-tab-ru"));
    fireEvent.change(screen.getByTestId("admin-announcement-title-ru"), {
      target: { value: "Новые работы" },
    });
    fireEvent.click(screen.getByTestId("admin-announcement-edit-save"));

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const patch = server.requests.find((request) => request.method === "PATCH");
    expect(patch?.body).toMatchObject({
      translations: {
        ru: { title: "Новые работы", body: "Сегодня" },
      },
      version: 1,
    });
  });

  it("sends only dirty locales and reports a stale version", async () => {
    const server = new FakeAdminServer();
    const stale = announcement();
    server.announcements = [{ ...stale, version: 2 }];
    vi.stubGlobal("fetch", server.fetchImpl);
    const onDone = vi.fn();
    renderEditor({ announcement: stale, onDone });

    fireEvent.click(screen.getByTestId("announcement-tab-ru"));
    fireEvent.change(screen.getByTestId("admin-announcement-title-ru"), {
      target: { value: "Новые работы" },
    });
    fireEvent.click(screen.getByTestId("admin-announcement-edit-save"));

    expect(
      await screen.findByText(/Someone else changed this announcement/),
    ).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    expect(server.requests.some((request) => request.method === "PATCH")).toBe(
      true,
    );
  });

  it("blocks the email checkbox on an active announcement", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({ announcement: announcement() });
    const checkbox = screen.getByTestId(
      "admin-announcement-sendemail",
    ) as HTMLButtonElement;
    expect(checkbox.disabled).toBe(true);
    expect(screen.getByTestId("announcement-email-locked")).toHaveTextContent(
      "Save it as a draft",
    );
  });

  it("warns that a future schedule still sends the letter immediately", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({
      announcement: announcement({
        active: false,
        sendEmail: true,
        emailSentAt: null,
        startsAt: Date.now() + 86_400_000,
      }),
    });
    expect(
      screen.getByTestId("announcement-email-future-warning"),
    ).toHaveTextContent("queued immediately");
  });

  it("blocks the strict preview when either language is missing", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({});
    fireEvent.change(screen.getByTestId("admin-announcement-title"), {
      target: { value: "Only English" },
    });
    fireEvent.change(screen.getByTestId("admin-announcement-body"), {
      target: { value: "Body" },
    });
    expect(
      screen.getByTestId("announcement-preview-blocked"),
    ).toHaveTextContent("Russian");
  });

  it("shows the fallback notice in the preview when the policy allows it", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({});
    fireEvent.change(screen.getByTestId("admin-announcement-title"), {
      target: { value: "Only English" },
    });
    fireEvent.change(screen.getByTestId("admin-announcement-body"), {
      target: { value: "Body" },
    });
    fireEvent.click(screen.getByTestId("announcement-policy-allow_fallback"));
    fireEvent.click(screen.getByTestId("announcement-preview-ru"));
    // The notice is written in the previewed viewer's language (RU here).
    expect(screen.getByTestId("announcement-preview-banner")).toHaveTextContent(
      "Это объявление доступно только на английском.",
    );
    expect(screen.getByTestId("announcement-preview-policy")).toHaveTextContent(
      "Fallback",
    );
  });

  it("uses the themed calendar instead of a native datetime input", async () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({});
    expect(
      document.querySelector('input[type="datetime-local"]'),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("admin-announcement-starts"));
    await act(() => vi.dynamicImportSettled());
    expect(screen.getByRole("grid")).toBeInTheDocument();
    expect(screen.getByText("Time")).toBeInTheDocument();
    expect(screen.getByTestId("admin-announcement-starts")).toHaveTextContent(
      "Set date and time",
    );
    // The panel must respect the space Radix actually found for it: on a
    // 768×340 viewport it flips above the trigger with only ~245px, and a
    // viewport-only cap lets the calendar header land off-screen.
    const panel = document.querySelector<HTMLElement>(
      "[data-radix-popper-content-wrapper] > *",
    );
    expect(panel?.style.maxHeight).toContain("--radix-popper-available-height");
  });

  it("previews the banner in the selected level tone", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({ announcement: announcement() });
    fireEvent.click(screen.getByTestId("admin-announcement-level"));
    fireEvent.click(
      screen.getByTestId("admin-announcement-level-option-warning"),
    );
    expect(screen.getByTestId("announcement-preview-banner")).toHaveAttribute(
      "data-tone",
      "warning",
    );
    expect(screen.getByTestId("admin-announcement-level")).toHaveTextContent(
      "Warning",
    );
  });

  it("previews the same corner card in a constrained faux corner", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({ announcement: announcement() });

    const preview = screen.getByTestId("announcement-preview-surface");
    expect(preview.className).toContain("min-h-[190px]");
    const card = screen.getByTestId("announcement-preview-banner");
    expect(card.className).toContain("pointer-events-auto");
    expect(card.parentElement?.className).toContain("max-w-[380px]");
    // The preview X is presentational: no dialog action is attached.
    expect(
      screen.getByTestId("announcement-preview-close"),
    ).toBeInTheDocument();
  });

  it("switches the preview to the success tone", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({ announcement: announcement() });
    fireEvent.click(screen.getByTestId("admin-announcement-level"));
    fireEvent.click(
      screen.getByTestId("admin-announcement-level-option-success"),
    );

    expect(screen.getByTestId("announcement-preview-banner")).toHaveAttribute(
      "data-tone",
      "success",
    );
    expect(screen.getByTestId("admin-announcement-level")).toHaveTextContent(
      "Success",
    );
  });

  it("validates the details link and renders its CTA only when valid", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({ announcement: announcement() });
    const link = screen.getByTestId("admin-announcement-link");
    const publish = screen.getByTestId(
      "admin-announcement-edit-save",
    ) as HTMLButtonElement;

    fireEvent.change(link, { target: { value: "ftp://example.com/notes" } });
    expect(
      screen.getByTestId("admin-announcement-link-error"),
    ).toHaveTextContent("valid http(s) URL");
    expect(publish.disabled).toBe(true);
    expect(screen.queryByTestId("announcement-preview-cta")).toBeNull();

    fireEvent.change(link, {
      target: { value: "https://example.com/releases/1.17" },
    });
    expect(
      screen.queryByTestId("admin-announcement-link-error"),
    ).not.toBeInTheDocument();
    expect(publish.disabled).toBe(false);
    const cta = screen.getByTestId("announcement-preview-cta");
    expect(cta).toHaveTextContent("View details");
    expect(cta).toHaveAttribute("href", "https://example.com/releases/1.17");
  });

  it("saves the optionally cleared link with the announcement", async () => {
    const seeded = { ...announcement(), active: false, linkUrl: null };
    const server = new FakeAdminServer();
    server.announcements.push(seeded);
    vi.stubGlobal("fetch", server.fetchImpl);
    const onDone = vi.fn();
    renderEditor({ announcement: seeded, onDone });

    fireEvent.change(screen.getByTestId("admin-announcement-link"), {
      target: { value: "https://example.com/notes" },
    });
    fireEvent.click(screen.getByTestId("admin-announcement-edit-save"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(server.announcements[0]?.linkUrl).toBe("https://example.com/notes");
  });

  it("renders a read-only operator view without save actions", () => {
    vi.stubGlobal("fetch", new FakeAdminServer().fetchImpl);
    renderEditor({ announcement: announcement(), readOnly: true });
    expect(screen.getByTestId("admin-announcement-title")).toBeDisabled();
    expect(
      screen.queryByTestId("admin-announcement-edit-save"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("admin-announcement-close")).toBeInTheDocument();
  });
});
