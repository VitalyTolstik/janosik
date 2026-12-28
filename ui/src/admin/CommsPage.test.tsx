import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type {
  AdminAnnouncementDto,
  AdminEmailTemplateDto,
} from "@janosik/shared";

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
 * Communications hub (TASK-62): the composer, the one-off mail form and the
 * editable mail templates, plus the announcement history tab it links to.
 * The fake admin API records every request, so payloads and "no request on an
 * invalid form" are asserted directly.
 */

type Lang = "en" | "ru";
type MessageKey = Parameters<typeof adminMessage>[0];

const STARTS_AT = new Date(2026, 10, 5, 10, 0).getTime();

function text(
  key: MessageKey,
  lang: Lang,
  params?: Record<string, string | number>,
) {
  return adminMessage(key, lang, params);
}

async function setLanguage(lang: Lang) {
  // The real detector reads this key on boot; changing the singleton as well
  // makes the choice effective in a test file whose i18n module is already
  // imported (the setup file clears localStorage between tests).
  localStorage.setItem("janosik-lang", lang);
  await ensureLocale(lang);
  await defaultI18n.changeLanguage(lang);
}

function renderComms() {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/comms"]}>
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

/** The link on the composer opens the history tab of the same hub. */
async function openHistory(lang: Lang = "en") {
  fireEvent.click(
    await screen.findByRole("link", {
      name: text("admin.announcements.title", lang),
    }),
  );
  return screen.findByTestId("admin-entity-panel");
}

/** A stable selector for one template's row (subject, badge, buttons). */
function templateRow(key: string): HTMLElement {
  const input = screen.getByTestId(`admin-template-subject-${key}`);
  const row = input.closest<HTMLElement>("div.space-y-2");
  if (row === null) throw new Error(`Template row not found: ${key}`);
  return row;
}

async function expectToast(message: string, variant: "success" | "error") {
  const toast = await screen.findByTestId("toast");
  expect(toast).toHaveAttribute("data-variant", variant);
  expect(toast).toHaveTextContent(message);
  return toast;
}

function emailTemplate(
  overrides: Partial<AdminEmailTemplateDto> = {},
): AdminEmailTemplateDto {
  return {
    key: "weekly_digest",
    label: "Weekly digest",
    subject: "Digest for {{board}}",
    bodyHtml: "<p>{{count}} tasks this week</p>",
    placeholders: ["board", "count"],
    custom: true,
    updatedBy: "master@example.com",
    updatedAt: 1,
    ...overrides,
  };
}

function translation(
  locale: "en" | "ru",
  title: string,
  body: string,
): AdminAnnouncementDto["translations"][number] {
  return {
    locale,
    title,
    body,
    origin: "human",
    translatedFrom: locale === "en" ? null : "en",
    sourceUpdatedAt: null,
    reviewedAt: 1,
    updatedAt: 1,
    updatedBy: "master@example.com",
  };
}

function announcement(
  overrides: Partial<AdminAnnouncementDto> = {},
): AdminAnnouncementDto {
  return {
    id: "ann-1",
    title: "Scheduled maintenance",
    body: "Tonight 22:00",
    sourceLocale: "en",
    fallbackPolicy: "require_all",
    translations: [
      translation("en", "Scheduled maintenance", "Tonight 22:00"),
      translation("ru", "Плановые работы", "Сегодня 22:00"),
    ],
    completeness: { en: true, ru: true },
    level: "warning",
    linkUrl: null,
    audience: "all",
    segment: null,
    active: true,
    sendEmail: true,
    emailSentAt: 1,
    startsAt: null,
    endsAt: null,
    version: 1,
    createdBy: "master@example.com",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function openAnnouncementEditor() {
  fireEvent.click(await screen.findByTestId("admin-announcement-new"));
  return screen.findByRole("dialog");
}

async function openRowActions(rowId: string) {
  const trigger = await screen.findByTestId(`admin-row-actions-${rowId}`);
  fireEvent.pointerDown(trigger, { button: 0 });
}

beforeEach(async () => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
  await setLanguage("en");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
});

describe.each(["en", "ru"] as const)("composer chrome (%s)", (lang) => {
  it("renders localized headings and rejects an invalid address before any request", async () => {
    await setLanguage(lang);
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    const t = (key: MessageKey, params?: Record<string, string | number>) =>
      text(key, lang, params);

    expect(
      await screen.findByRole("heading", { name: t("admin.comms.title") }),
    ).toBeVisible();
    expect(screen.getByText(t("admin.comms.subtitle"))).toBeVisible();
    expect(
      screen.getByRole("heading", { name: t("admin.comms.email.title") }),
    ).toBeVisible();
    expect(
      await screen.findByText(
        t("admin.comms.templates.placeholders", {
          list: "{{code}}, {{minutes}}",
        }),
      ),
    ).toBeVisible();
    expect(screen.getByText(t("admin.comms.default"))).toBeVisible();
    expect(screen.getByTestId("admin-email-send")).toHaveTextContent(
      t("admin.comms.email.send"),
    );

    fireEvent.change(screen.getByTestId("admin-email-to"), {
      target: { value: "not-an-address" },
    });
    expect(await screen.findByText(t("admin.validation.email"))).toBeVisible();
    expect(screen.getByTestId("admin-email-send")).toBeDisabled();
    expect(
      server.requests.filter(
        (request) =>
          request.method === "POST" && request.path === "/admin/email/send",
      ),
    ).toHaveLength(0);
  });
});

describe("email templates", () => {
  it("marks custom and default rows and lists their placeholders", async () => {
    const server = new FakeAdminServer();
    server.emailTemplates.push(emailTemplate());
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    expect(await screen.findByText("Weekly digest")).toBeVisible();
    const defaultRow = templateRow("verification_code");
    const customRow = templateRow("weekly_digest");

    expect(
      within(defaultRow).getByText(text("admin.comms.default", "en")),
    ).toBeVisible();
    expect(
      within(customRow).getByText(text("admin.comms.custom", "en")),
    ).toBeVisible();
    expect(
      within(defaultRow).getByText(
        text("admin.comms.templates.placeholders", "en", {
          list: "{{code}}, {{minutes}}",
        }),
      ),
    ).toBeVisible();
    expect(
      within(customRow).getByText(
        text("admin.comms.templates.placeholders", "en", {
          list: "{{board}}, {{count}}",
        }),
      ),
    ).toBeVisible();
  });

  it("shows the load error and recovers on retry", async () => {
    const server = new FakeAdminServer();
    server.failNext = ["/admin/email-templates"];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    expect(await screen.findByTestId("admin-error-state")).toBeVisible();
    expect(screen.getByText(text("admin.common.error", "en"))).toBeVisible();

    fireEvent.click(screen.getByTestId("admin-error-retry"));
    expect(
      await screen.findByTestId("admin-template-subject-verification_code"),
    ).toBeVisible();
    expect(
      server.requests.filter(
        (request) =>
          request.method === "GET" && request.path === "/admin/email-templates",
      ),
    ).toHaveLength(2);
  });

  it("previews sample substitutions and leaves an unknown placeholder intact", async () => {
    const server = new FakeAdminServer();
    server.emailTemplates.push(
      emailTemplate({
        subject: "Hi {{board}} — {{mystery}}",
        bodyHtml: "<p>{{code}} / {{minutes}} / {{mystery}}</p>",
      }),
    );
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    const trigger = await screen.findByTestId(
      "admin-template-preview-weekly_digest",
    );
    const subject = screen.getByTestId("admin-template-subject-weekly_digest");
    fireEvent.change(subject, {
      target: { value: "Draft {{board}} — {{mystery}}" },
    });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Draft Product board — {{mystery}}"),
    ).toBeVisible();
    expect(
      within(dialog).getByTestId("admin-template-preview-frame"),
    ).toHaveAttribute("srcdoc", "<p>482913 / 10 / {{mystery}}</p>");
    const frame = within(dialog).getByTestId("admin-template-preview-frame");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).toHaveAttribute("tabindex", "-1");
    const close = within(dialog).getByTestId("admin-template-preview-close");
    await waitFor(() => expect(close).toHaveFocus());
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(subject).toHaveValue("Draft {{board}} — {{mystery}}");
  });

  it("saves the edited subject and body with the exact PUT payload", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    fireEvent.change(
      await screen.findByTestId("admin-template-subject-verification_code"),
      { target: { value: "Updated subject" } },
    );
    fireEvent.change(
      screen.getByTestId("admin-template-body-verification_code"),
      { target: { value: "<p>Updated {{code}}</p>" } },
    );
    fireEvent.click(
      screen.getByTestId("admin-template-save-verification_code"),
    );

    await expectToast(text("admin.comms.saved", "en"), "success");
    const put = server.requests.find(
      (request) =>
        request.method === "PUT" &&
        request.path === "/admin/email-templates/verification_code",
    );
    expect(put?.body).toEqual({
      subject: "Updated subject",
      bodyHtml: "<p>Updated {{code}}</p>",
    });
    expect(
      within(templateRow("verification_code")).getByText(
        text("admin.comms.custom", "en"),
      ),
    ).toBeVisible();
    expect(server.emailTemplates[0]?.custom).toBe(true);
  });

  it("reports a failed save and never shows a false success", async () => {
    const server = new FakeAdminServer();
    server.failNext = ["/admin/email-templates/verification_code"];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    fireEvent.change(
      await screen.findByTestId("admin-template-subject-verification_code"),
      { target: { value: "Doomed edit" } },
    );
    fireEvent.click(
      screen.getByTestId("admin-template-save-verification_code"),
    );

    await expectToast(text("admin.common.actionFailed", "en"), "error");
    expect(screen.queryByText(text("admin.comms.saved", "en"))).toBeNull();
    expect(
      within(templateRow("verification_code")).getByText(
        text("admin.comms.default", "en"),
      ),
    ).toBeVisible();
    expect(server.emailTemplates[0]?.custom).toBe(false);
  });

  it("asks before resetting and sends no DELETE when cancelled", async () => {
    const server = new FakeAdminServer();
    server.emailTemplates.push(emailTemplate());
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    fireEvent.click(
      await screen.findByTestId("admin-template-reset-weekly_digest"),
    );
    const dialog = await screen.findByRole("dialog");
    const title = text("admin.comms.templates.resetConfirm.title", "en", {
      name: "Weekly digest",
    });
    expect(within(dialog).getByText(title)).toBeVisible();
    expect(
      within(dialog).getByText(
        text("admin.comms.templates.resetConfirm.body", "en"),
      ),
    ).toBeVisible();
    expect(
      server.requests.filter((request) => request.method === "DELETE"),
    ).toHaveLength(0);

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: text("admin.common.cancel", "en"),
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(
      server.requests.filter((request) => request.method === "DELETE"),
    ).toHaveLength(0);
  });

  it("resets a custom template only after confirmation", async () => {
    const server = new FakeAdminServer();
    server.emailTemplates.push(emailTemplate());
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    fireEvent.click(
      await screen.findByTestId("admin-template-reset-weekly_digest"),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByTestId(
        "admin-confirm-accept",
      ),
    );

    await expectToast(text("admin.comms.templates.resetDone", "en"), "success");
    expect(
      server.requests.filter(
        (request) =>
          request.method === "DELETE" &&
          request.path === "/admin/email-templates/weekly_digest",
      ),
    ).toHaveLength(1);
    await waitFor(() =>
      expect(
        within(templateRow("weekly_digest")).getByText(
          text("admin.comms.default", "en"),
        ),
      ).toBeVisible(),
    );
    expect(server.emailTemplates[1]?.custom).toBe(false);
  });
});

describe("one-off email", () => {
  it("keeps Send disabled until every required field is valid", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    const send = await screen.findByTestId("admin-email-send");
    expect(send).toBeDisabled();

    fireEvent.change(screen.getByTestId("admin-email-to"), {
      target: { value: "person@example.com" },
    });
    expect(send).toBeDisabled();

    fireEvent.change(screen.getByTestId("admin-email-subject"), {
      target: { value: "Hello" },
    });
    expect(send).toBeDisabled();

    fireEvent.change(screen.getByTestId("admin-email-body"), {
      target: { value: "Line one" },
    });
    expect(send).toBeEnabled();

    fireEvent.change(screen.getByTestId("admin-email-subject"), {
      target: { value: "   " },
    });
    expect(send).toBeDisabled();

    expect(
      server.requests.filter(
        (request) =>
          request.method === "POST" && request.path === "/admin/email/send",
      ),
    ).toHaveLength(0);
  });

  it("posts the exact letter, reports success and clears the form", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    await screen.findByTestId("admin-email-to");
    fireEvent.change(screen.getByTestId("admin-email-to"), {
      target: { value: "person@example.com" },
    });
    fireEvent.change(screen.getByTestId("admin-email-subject"), {
      target: { value: "Release notes" },
    });
    fireEvent.change(screen.getByTestId("admin-email-body"), {
      target: { value: "Line one\nLine two" },
    });
    fireEvent.click(screen.getByTestId("admin-email-send"));

    await expectToast(text("admin.comms.sent", "en"), "success");
    const posts = server.requests.filter(
      (request) =>
        request.method === "POST" && request.path === "/admin/email/send",
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({
      to: "person@example.com",
      subject: "Release notes",
      body: "Line one\nLine two",
    });
    expect(screen.getByTestId("admin-email-to")).toHaveValue("");
    expect(screen.getByTestId("admin-email-subject")).toHaveValue("");
    expect(screen.getByTestId("admin-email-body")).toHaveValue("");
  });

  it("reports a server refusal and keeps the typed letter", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/admin/email/send")) {
        return new Response(
          JSON.stringify({ ok: false, error: "Mailbox unavailable" }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return server.fetchImpl(input, init);
    }) as typeof fetch);
    renderComms();

    await screen.findByTestId("admin-email-to");
    fireEvent.change(screen.getByTestId("admin-email-to"), {
      target: { value: "person@example.com" },
    });
    fireEvent.change(screen.getByTestId("admin-email-subject"), {
      target: { value: "Hello" },
    });
    fireEvent.change(screen.getByTestId("admin-email-body"), {
      target: { value: "Body" },
    });
    fireEvent.click(screen.getByTestId("admin-email-send"));

    await expectToast("Mailbox unavailable", "error");
    expect(screen.queryByText(text("admin.comms.sent", "en"))).toBeNull();
    expect(screen.getByTestId("admin-email-to")).toHaveValue(
      "person@example.com",
    );
    expect(screen.getByTestId("admin-email-subject")).toHaveValue("Hello");
    expect(screen.getByTestId("admin-email-body")).toHaveValue("Body");
  });
});

describe("announcement composer", () => {
  it("blocks incomplete drafts and publishes only a complete form", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    const dialog = await openAnnouncementEditor();
    const publish = () => screen.getByTestId("admin-announcement-publish");
    const draft = () => screen.getByTestId("admin-announcement-save-draft");

    expect(publish()).toBeDisabled();
    expect(draft()).toBeDisabled();

    fireEvent.change(screen.getByTestId("admin-announcement-title"), {
      target: { value: "Planned maintenance" },
    });
    expect(publish()).toBeDisabled();
    expect(draft()).toBeDisabled();

    fireEvent.change(screen.getByTestId("admin-announcement-body"), {
      target: { value: "Tonight 22:00" },
    });
    // One complete language is enough for a draft, but strict publication
    // still needs Russian.
    expect(draft()).toBeEnabled();
    expect(publish()).toBeDisabled();

    fireEvent.click(
      within(dialog).getByText(text("admin.comms.schedule", "en")),
    );
    expect(screen.getByTestId("admin-announcement-starts")).toBeVisible();
    expect(screen.getByTestId("admin-announcement-ends")).toBeVisible();

    fireEvent.change(screen.getByTestId("admin-announcement-link"), {
      target: { value: "ftp://example.com/notes" },
    });
    expect(
      await screen.findByTestId("admin-announcement-link-error"),
    ).toHaveTextContent(text("admin.comms.validation.link", "en"));
    expect(publish()).toBeDisabled();
    expect(draft()).toBeDisabled();

    expect(
      server.requests.filter(
        (request) =>
          request.method === "POST" && request.path === "/admin/announcements",
      ),
    ).toHaveLength(0);
  });

  it("publishes both languages with the exact POST payload", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    const dialog = await openAnnouncementEditor();
    fireEvent.change(within(dialog).getByTestId("admin-announcement-title"), {
      target: { value: "Planned maintenance" },
    });
    fireEvent.change(within(dialog).getByTestId("admin-announcement-body"), {
      target: { value: "Tonight 22:00" },
    });
    fireEvent.click(within(dialog).getByTestId("announcement-tab-ru"));
    fireEvent.change(
      within(dialog).getByTestId("admin-announcement-title-ru"),
      { target: { value: "Плановые работы" } },
    );
    fireEvent.change(within(dialog).getByTestId("admin-announcement-body-ru"), {
      target: { value: "Сегодня 22:00" },
    });

    fireEvent.click(screen.getByTestId("admin-announcement-publish"));

    await expectToast(
      text("admin.comms.announcementPublished", "en"),
      "success",
    );
    const posts = server.requests.filter(
      (request) =>
        request.method === "POST" && request.path === "/admin/announcements",
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({
      fallbackPolicy: "require_all",
      level: "info",
      linkUrl: null,
      audience: "all",
      segment: null,
      active: true,
      sendEmail: false,
      startsAt: null,
      endsAt: null,
      sourceLocale: "en",
      translations: {
        en: { title: "Planned maintenance", body: "Tonight 22:00" },
        ru: { title: "Плановые работы", body: "Сегодня 22:00" },
      },
    });
    expect(server.announcements).toHaveLength(1);
    expect(server.announcements[0]?.completeness).toEqual({
      en: true,
      ru: true,
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("keeps the dialog open and shows the API error without a success toast", async () => {
    const server = new FakeAdminServer();
    server.failNext = ["/admin/announcements"];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    const dialog = await openAnnouncementEditor();
    fireEvent.change(within(dialog).getByTestId("admin-announcement-title"), {
      target: { value: "Planned maintenance" },
    });
    fireEvent.change(within(dialog).getByTestId("admin-announcement-body"), {
      target: { value: "Tonight 22:00" },
    });
    fireEvent.click(
      within(dialog).getByTestId("announcement-policy-allow_fallback"),
    );
    fireEvent.click(screen.getByTestId("admin-announcement-publish"));

    const validation = await screen.findByTestId("announcement-validation");
    expect(validation).toHaveTextContent("boom");
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(
      screen.queryByText(text("admin.comms.announcementPublished", "en")),
    ).toBeNull();
    expect(server.announcements).toHaveLength(0);
  });
});

describe("announcement history", () => {
  it.each([
    ["OWNER", "admin.announcements.action.edit"],
    ["OPERATOR", "admin.announcements.action.view"],
  ] as const)(
    "returns focus to the announcement row after closing as %s",
    async (role, action) => {
      const server = new FakeAdminServer();
      server.sessionRole = role;
      server.announcements = [announcement()];
      vi.stubGlobal("fetch", server.fetchImpl);
      renderComms();
      await openHistory();
      await openRowActions("ann-1");
      fireEvent.click(
        await screen.findByRole("menuitem", { name: text(action, "en") }),
      );
      const dialog = await screen.findByRole("dialog");
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() =>
        expect(screen.getByTestId("admin-row-actions-ann-1")).toHaveFocus(),
      );
    },
  );
  it("opens from the composer and shows the empty state", async () => {
    const server = new FakeAdminServer();
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    await openHistory();
    expect(
      await screen.findByText(text("admin.common.empty", "en")),
    ).toBeVisible();
    expect(screen.getByTestId("admin-hub-tab-history")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByTestId("admin-row-announcements-0")).toBeNull();
  });

  it("renders title, body, status, audience and mail state per row", async () => {
    const server = new FakeAdminServer();
    server.announcements = [
      announcement(),
      announcement({
        id: "ann-2",
        title: "New feature",
        body: "Try the board filter",
        translations: [
          translation("en", "New feature", "Try the board filter"),
          translation("ru", "Новая функция", "Попробуйте фильтр"),
        ],
        level: "info",
        fallbackPolicy: "allow_fallback",
        audience: "segment",
        segment: "qa@example.com",
        active: false,
        sendEmail: false,
        emailSentAt: null,
      }),
    ];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    await openHistory();
    const activeRow = await screen.findByTestId("admin-row-announcements-0");
    const inactiveRow = screen.getByTestId("admin-row-announcements-1");

    expect(within(activeRow).getByText("Scheduled maintenance")).toBeVisible();
    expect(within(activeRow).getByText("Tonight 22:00")).toBeVisible();
    expect(
      within(activeRow).getByText(text("admin.observability.on", "en")),
    ).toBeVisible();
    expect(
      within(activeRow).getByText(text("admin.comms.audience.all", "en")),
    ).toBeVisible();
    expect(
      within(activeRow).getByText(text("admin.comms.email.sentBadge", "en")),
    ).toBeVisible();

    expect(within(inactiveRow).getByText("New feature")).toBeVisible();
    expect(within(inactiveRow).getByText("Try the board filter")).toBeVisible();
    expect(
      within(inactiveRow).getByText(text("admin.observability.off", "en")),
    ).toBeVisible();
    expect(within(inactiveRow).getByText("qa@example.com")).toBeVisible();
    expect(within(inactiveRow).getByText("—")).toBeVisible();
  });

  it("edits a row, preserves its schedule and refreshes the table", async () => {
    const server = new FakeAdminServer();
    server.announcements = [
      announcement({
        level: "info",
        startsAt: STARTS_AT,
        sendEmail: false,
        emailSentAt: null,
      }),
    ];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    await openHistory();
    await screen.findByTestId("admin-row-announcements-0");
    await openRowActions("ann-1");
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: text("admin.announcements.action.edit", "en"),
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByText(text("admin.comms.schedule", "en")),
    );
    expect(
      screen.getByTestId("admin-announcement-starts"),
    ).not.toHaveTextContent(text("admin.comms.schedule.set", "en"));

    fireEvent.change(within(dialog).getByTestId("admin-announcement-title"), {
      target: { value: "Updated maintenance" },
    });
    fireEvent.click(screen.getByTestId("admin-announcement-edit-save"));

    await expectToast(text("admin.comms.announcementSaved", "en"), "success");
    const patch = server.requests.find((request) => request.method === "PATCH");
    expect(patch?.body).toEqual({
      fallbackPolicy: "require_all",
      level: "info",
      linkUrl: null,
      audience: "all",
      segment: null,
      active: true,
      sendEmail: false,
      startsAt: STARTS_AT,
      endsAt: null,
      sourceLocale: "en",
      translations: {
        en: { title: "Updated maintenance", body: "Tonight 22:00" },
      },
      version: 1,
    });
    expect(await screen.findByText("Updated maintenance")).toBeVisible();
  });

  it("surfaces a stale-version conflict without a false success", async () => {
    const server = new FakeAdminServer();
    server.announcements = [announcement()];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    await openHistory();
    await screen.findByTestId("admin-row-announcements-0");
    await openRowActions("ann-1");
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: text("admin.announcements.action.edit", "en"),
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByTestId("admin-announcement-title"), {
      target: { value: "Concurrent edit" },
    });

    // Someone else saved after this dialog loaded the row.
    const serverRow = server.announcements[0];
    if (serverRow === undefined) throw new Error("announcement not seeded");
    serverRow.version = 2;
    fireEvent.click(screen.getByTestId("admin-announcement-edit-save"));

    const validation = await screen.findByTestId("announcement-validation");
    expect(validation).toHaveTextContent(
      text("admin.comms.staleAnnouncement", "en"),
    );
    expect(screen.getByRole("dialog")).toBeVisible();
    const patch = server.requests.find((request) => request.method === "PATCH");
    expect((patch?.body as { version?: number }).version).toBe(1);
    expect(
      screen.queryByText(text("admin.comms.announcementSaved", "en")),
    ).toBeNull();
    expect(screen.getByText("Scheduled maintenance")).toBeVisible();
  });

  it("deletes a row only after the confirmation and removes it from the list", async () => {
    const server = new FakeAdminServer();
    server.announcements = [announcement()];
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    await openHistory();
    await screen.findByTestId("admin-row-announcements-0");
    await openRowActions("ann-1");
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: text("admin.common.delete", "en"),
      }),
    );
    expect(await screen.findByTestId("admin-confirm-accept")).toBeVisible();
    expect(
      server.requests.filter((request) => request.method === "DELETE"),
    ).toHaveLength(0);

    fireEvent.click(screen.getByTestId("admin-confirm-accept"));
    await waitFor(() =>
      expect(
        server.requests.some(
          (request) =>
            request.method === "DELETE" &&
            request.path === "/admin/announcements/ann-1",
        ),
      ).toBe(true),
    );
    expect(
      await screen.findByText(text("admin.common.empty", "en")),
    ).toBeVisible();
    expect(server.announcements).toHaveLength(0);
  });
});

describe("owner-only writes", () => {
  it("renders the composer read-only for an operator", async () => {
    const server = new FakeAdminServer();
    server.sessionRole = "OPERATOR";
    server.emailTemplates.push(emailTemplate());
    vi.stubGlobal("fetch", server.fetchImpl);
    renderComms();

    expect(
      await screen.findByTestId("admin-template-subject-verification_code"),
    ).toBeDisabled();
    expect(screen.getByTestId("admin-announcement-new")).toBeDisabled();
    expect(screen.getByTestId("admin-email-to")).toBeDisabled();
    expect(screen.getByTestId("admin-email-subject")).toBeDisabled();
    expect(screen.getByTestId("admin-email-body")).toBeDisabled();
    expect(screen.getByTestId("admin-email-send")).toBeDisabled();
    expect(
      screen.getByTestId("admin-template-save-verification_code"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("admin-template-reset-weekly_digest"),
    ).toBeDisabled();
  });
});
