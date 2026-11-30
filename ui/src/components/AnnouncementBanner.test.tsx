import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AnnouncementBanner } from "@/components/AnnouncementBanner";
import { AuthContext, type AuthValue } from "@/auth/AuthContext";
import { I18nProvider } from "@/i18n";
import { defaultI18n } from "@/i18n/i18n";

const { activeAnnouncements, dismissAnnouncement } = vi.hoisted(() => ({
  activeAnnouncements: vi.fn(),
  dismissAnnouncement: vi.fn(),
}));

vi.mock("@/api/client", () => ({
  isApiEnabled: () => true,
  api: { activeAnnouncements, dismissAnnouncement },
}));

const AUTH: AuthValue = {
  status: "authenticated",
  user: null,
  login: async () => {},
  register: async () => {},
  updateUser: () => {},
  logout: async () => {},
  registerBeforeLogout: () => () => {},
  impersonating: false,
  exitImpersonation: () => {},
};

function announcement(
  overrides: Partial<{
    id: string;
    title: string;
    body: string;
    level: "info" | "warning" | "danger" | "success";
    linkUrl: string | null;
    contentLocale: "en" | "ru" | null;
    requestedLocale: "en" | "ru";
    isFallback: boolean;
    version: number;
  }> = {},
) {
  return {
    id: "a-1",
    title: "Maintenance",
    body: "Tonight",
    level: "info" as const,
    linkUrl: null as string | null,
    contentLocale: "en" as const,
    requestedLocale: "en" as const,
    isFallback: false,
    version: 1,
    ...overrides,
  };
}

function renderBanner() {
  return render(
    <I18nProvider>
      <AuthContext.Provider value={AUTH}>
        <AnnouncementBanner />
      </AuthContext.Provider>
    </I18nProvider>,
  );
}

beforeEach(async () => {
  activeAnnouncements.mockReset();
  dismissAnnouncement.mockReset();
  localStorage.clear();
  await defaultI18n.changeLanguage("en");
});

afterEach(async () => {
  await act(async () => {
    await defaultI18n.changeLanguage("en");
  });
});

describe("AnnouncementBanner", () => {
  it("keeps a fitting announcement stack out of a scroll container", async () => {
    activeAnnouncements.mockResolvedValue([announcement()]);
    renderBanner();

    await screen.findByRole("status");
    const stack = document.querySelector(".janosik-announcement-stack");
    expect(stack).not.toBeNull();
    // `overflow-y-auto` clipped the bottom corners of the last card; only
    // scroll when the cards truly do not fit.
    expect(stack!.className).not.toContain("overflow-y-auto");
  });

  it("maps all four announcement levels onto their tone cards", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-info", title: "Info", body: "Info body" }),
      announcement({
        id: "a-warning",
        title: "Warning",
        body: "Warning body",
        level: "warning",
      }),
      announcement({
        id: "a-danger",
        title: "Danger",
        body: "Danger body",
        level: "danger",
      }),
      announcement({
        id: "a-success",
        title: "Success",
        body: "Success body",
        level: "success",
      }),
    ]);

    renderBanner();

    const banner = await screen.findByTestId("announcement-banner");
    expect(banner.querySelector('[data-tone="info"]')).toHaveTextContent(
      "Info",
    );
    expect(banner.querySelector('[data-tone="warning"]')).toHaveTextContent(
      "Warning",
    );
    expect(banner.querySelector('[data-tone="danger"]')).toHaveTextContent(
      "Danger",
    );
    expect(banner.querySelector('[data-tone="success"]')).toHaveTextContent(
      "Success",
    );
    // Warnings and errors interrupt; info/success are polite statuses.
    expect(within(banner).getAllByRole("alert")).toHaveLength(2);
    expect(within(banner).getAllByRole("status")).toHaveLength(2);
  });

  it("renders a fixed bottom-right stack that ignores clicks outside the cards", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-1", title: "First" }),
      announcement({ id: "a-2", title: "Second" }),
      announcement({ id: "a-3", title: "Third" }),
    ]);

    renderBanner();

    const banner = await screen.findByTestId("announcement-banner");
    expect(banner.className).toContain("fixed");
    expect(banner.className).toContain(
      "bottom-[calc(1rem_+_env(safe-area-inset-bottom)_+_var(--janosik-bulk-bar-inset,0px))]",
    );
    expect(banner.className).toContain("flex-col");
    expect(banner.className).toContain("pointer-events-none");
    expect(banner.className).toContain("janosik-announcement-shell");
    expect(banner.className).toContain("z-[45]");
    expect(banner.className).toContain("sm:w-[380px]");
    expect(banner.className).toContain(
      "left-[max(1rem,env(safe-area-inset-left))]",
    );
    expect(banner.className).toContain(
      "right-[max(1rem,env(safe-area-inset-right))]",
    );
    // A fitting stack must stay overflow-visible: a scroll container clipped
    // the bottom corners of the last card.
    expect(
      banner.querySelector(".janosik-announcement-stack")?.className,
    ).not.toContain("overflow-y-auto");
    // The server returns newest first; the render reverses it so the newest
    // card is the last DOM child at the bottom corner.
    const cards = banner.querySelectorAll("[data-tone]");
    expect(cards).toHaveLength(3);
    expect(cards[0]).toHaveTextContent("Third");
    expect(cards[cards.length - 1]).toHaveTextContent("First");
    for (const card of cards) {
      expect(card.className).toContain("pointer-events-auto");
    }
    // jsdom has no layout hit-testing, so the click-through contract is
    // asserted on the container/card pointer-events classes; the real hit-test
    // runs in the visual-review browser measurement.
  });

  it("pins the newest card and scrolls to earlier ones without an interactive container", async () => {
    const clientHeight = vi
      .spyOn(Element.prototype, "clientHeight", "get")
      .mockImplementation(function (this: Element) {
        return this.classList.contains("janosik-announcement-stack") ? 160 : 0;
      });
    const scrollHeight = vi
      .spyOn(Element.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: Element) {
        return this.classList.contains("janosik-announcement-stack") ? 400 : 0;
      });
    try {
      activeAnnouncements.mockResolvedValue([
        announcement({ id: "a-1", title: "First" }),
        announcement({ id: "a-2", title: "Second" }),
        announcement({ id: "a-3", title: "Third" }),
        announcement({ id: "a-4", title: "Fourth" }),
      ]);
      await act(async () => {
        renderBanner();
        await Promise.resolve();
      });

      const earlier = await screen.findByTestId("announcement-earlier");
      expect(earlier.className).toContain("pointer-events-auto");
      const banner = screen.getByTestId("announcement-banner");
      const stack = banner.querySelector<HTMLElement>(
        ".janosik-announcement-stack",
      );
      expect(stack).not.toBeNull();
      expect(stack?.className).toContain("pointer-events-none");
      expect(stack?.className).toContain("janosik-announcement-scrollable");
      // The newest card is pinned to the corner; Earlier goes back to the top.
      expect(stack?.scrollTop).toBe(400);
      const scrollTo = vi.fn();
      if (stack !== null) stack.scrollTo = scrollTo;
      await userEvent.click(earlier);
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    } finally {
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
    }
  });

  it("switches between inline and compact Earlier without a feedback loop", async () => {
    let baseHeight = 128;
    let resizeCallback: (() => void) | null = null;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class CapturingResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = () => callback([], this as unknown as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      CapturingResizeObserver as unknown as typeof ResizeObserver;
    const clientHeight = vi
      .spyOn(Element.prototype, "clientHeight", "get")
      .mockImplementation(function (this: Element) {
        if (!this.classList.contains("janosik-announcement-stack")) return 0;
        const inlineMounted =
          document.querySelector('[data-testid="announcement-earlier"]') !==
          null;
        return Math.max(0, baseHeight - (inlineMounted ? 52 : 0));
      });
    const scrollHeight = vi
      .spyOn(Element.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: Element) {
        return this.classList.contains("janosik-announcement-stack") ? 400 : 0;
      });
    try {
      activeAnnouncements.mockResolvedValue([
        announcement({ id: "a-1", title: "First" }),
        announcement({ id: "a-2", title: "Second" }),
        announcement({ id: "a-3", title: "Third" }),
        announcement({ id: "a-4", title: "Fourth" }),
      ]);
      await act(async () => {
        renderBanner();
        await Promise.resolve();
      });

      const measureAt = async (height: number) => {
        baseHeight = height;
        await act(async () => {
          resizeCallback?.();
          await Promise.resolve();
        });
      };

      // 128 px leaves room for the stack plus the 52 px inline block only
      // below the threshold; the compact overlay is shown instead.
      const compactButton = await screen.findByTestId(
        "announcement-earlier-compact",
      );
      expect(compactButton).toBeInTheDocument();
      expect(compactButton.className).toContain("pointer-events-auto");
      expect(screen.queryByTestId("announcement-earlier")).toBeNull();
      for (const height of [56, 76, 80, 128]) {
        await measureAt(height);
        expect(
          screen.getByTestId("announcement-earlier-compact"),
        ).toBeInTheDocument();
        expect(screen.queryByTestId("announcement-earlier")).toBeNull();
      }

      await measureAt(132);
      expect(screen.getByTestId("announcement-earlier")).toBeInTheDocument();
      expect(screen.queryByTestId("announcement-earlier-compact")).toBeNull();
      // While inline is mounted the stack measures 80 px. Recovering the
      // 52 px block keeps the state stable instead of hiding the button.
      await act(async () => {
        resizeCallback?.();
        await Promise.resolve();
      });
      expect(screen.getByTestId("announcement-earlier")).toBeInTheDocument();
      expect(screen.queryByTestId("announcement-earlier-compact")).toBeNull();

      await measureAt(131);
      expect(
        screen.getByTestId("announcement-earlier-compact"),
      ).toBeInTheDocument();
      expect(screen.queryByTestId("announcement-earlier")).toBeNull();

      // The compact handle is click-through-safe (pointer-events auto on the
      // button only) and scrolls the stack to the oldest card.
      const banner = screen.getByTestId("announcement-banner");
      const stack = banner.querySelector<HTMLElement>(
        ".janosik-announcement-stack",
      );
      const scrollTo = vi.fn();
      if (stack !== null) stack.scrollTo = scrollTo;
      await userEvent.click(screen.getByTestId("announcement-earlier-compact"));
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
    }
  });

  it("does not auto-hide an announcement", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-1", title: "Persistent" }),
    ]);
    vi.useFakeTimers();
    try {
      await act(async () => {
        renderBanner();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText("Persistent")).toBeInTheDocument();

      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText("Persistent")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the CTA only when a link is present and opens it safely", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({
        id: "a-cta",
        title: "Release notes",
        linkUrl: "https://example.com/releases/1.17",
      }),
      announcement({ id: "a-plain", title: "No CTA" }),
    ]);
    renderBanner();

    const cta = await screen.findByTestId("announcement-cta-a-cta");
    expect(cta).toHaveTextContent("View details");
    expect(cta).toHaveAttribute("href", "https://example.com/releases/1.17");
    expect(cta).toHaveAttribute("target", "_blank");
    expect(cta.getAttribute("rel")).toContain("noopener");
    expect(cta.getAttribute("rel")).toContain("noreferrer");
    expect(screen.queryByTestId("announcement-cta-a-plain")).toBeNull();
  });

  it("falls back to the info tone for an unknown wire level", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-odd", level: "bogus" as never }),
    ]);
    renderBanner();
    const title = await screen.findByText("Maintenance");
    expect(title.closest("[data-tone]")).toHaveAttribute("data-tone", "info");
  });

  it("shows the localized fallback notice and tags the content language", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({
        id: "a-ru",
        title: "Плановые работы",
        body: "Сервер недоступен",
        contentLocale: "ru",
        requestedLocale: "en",
        isFallback: true,
      }),
    ]);

    renderBanner();

    const notice = await screen.findByTestId("announcement-fallback-a-ru");
    expect(notice).toHaveTextContent(
      "This announcement is available in Russian only.",
    );
    expect(notice).toHaveAttribute("lang", "en");
    expect(screen.getByText("Плановые работы")).toHaveAttribute("lang", "ru");
    expect(screen.getByText("Сервер недоступен")).toHaveAttribute("lang", "ru");
  });

  it("does not show a notice when the viewer's language is exact", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({
        id: "a-ru",
        title: "Плановые работы",
        body: "Сервер недоступен",
        contentLocale: "ru",
        requestedLocale: "ru",
        isFallback: false,
      }),
    ]);

    renderBanner();

    await screen.findByText("Плановые работы");
    expect(screen.queryByTestId("announcement-fallback-a-ru")).toBeNull();
    expect(screen.getByText("Плановые работы")).toHaveAttribute("lang", "ru");
  });

  it("refetches in the new language when the interface language changes", async () => {
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-1", title: "English" }),
    ]);

    renderBanner();
    await screen.findByText("English");
    expect(activeAnnouncements).toHaveBeenCalledWith("en");

    activeAnnouncements.mockResolvedValue([
      announcement({
        id: "a-1",
        title: "Русский",
        contentLocale: "ru",
        requestedLocale: "ru",
      }),
    ]);
    await act(async () => {
      await defaultI18n.changeLanguage("ru");
    });

    expect(await screen.findByText("Русский")).toBeInTheDocument();
    expect(activeAnnouncements).toHaveBeenCalledWith("ru");
  });

  it("hides stale items when the language changes and the refetch fails", async () => {
    activeAnnouncements.mockResolvedValueOnce([
      announcement({ id: "a-1", title: "English" }),
    ]);
    renderBanner();
    await screen.findByText("English");

    activeAnnouncements.mockRejectedValueOnce(new Error("offline"));
    activeAnnouncements.mockResolvedValue([]);
    await act(async () => {
      await defaultI18n.changeLanguage("ru");
    });

    expect(screen.queryByText("English")).not.toBeInTheDocument();
  });

  it("dismisses one announcement through the API and optimistically hides it", async () => {
    dismissAnnouncement.mockResolvedValue({ dismissed: true, version: 1 });
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-1", title: "Maintenance", body: "Tonight" }),
    ]);

    renderBanner();

    expect(await screen.findByText("Maintenance")).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("announcement-dismiss-a-1"));

    expect(screen.queryByText("Maintenance")).not.toBeInTheDocument();
    expect(dismissAnnouncement).toHaveBeenCalledWith("a-1", 1);
    expect(localStorage.getItem("janosik.announcements.dismissed")).toBeNull();
  });

  it("removes the legacy global key and does not filter announcements by it", async () => {
    localStorage.setItem("janosik.announcements.dismissed", '["a-1"]');
    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-1", title: "Old news", body: "" }),
    ]);

    renderBanner();

    expect(await screen.findByText("Old news")).toBeInTheDocument();
    expect(localStorage.getItem("janosik.announcements.dismissed")).toBeNull();
  });

  it("restores the notice when the dismissal and the refetch both fail", async () => {
    activeAnnouncements.mockResolvedValueOnce([
      announcement({ id: "a-1", title: "Maintenance", body: "Tonight" }),
    ]);
    dismissAnnouncement.mockRejectedValue(new Error("offline"));
    renderBanner();
    await screen.findByText("Maintenance");

    activeAnnouncements.mockRejectedValue(new Error("offline"));
    await userEvent.click(screen.getByTestId("announcement-dismiss-a-1"));

    expect(await screen.findByText("Maintenance")).toBeInTheDocument();
  });

  it("refetches and shows the updated version after a stale dismissal", async () => {
    activeAnnouncements.mockResolvedValueOnce([
      announcement({ id: "a-1", title: "Old text", version: 1 }),
    ]);
    dismissAnnouncement.mockRejectedValue({ status: 409, currentVersion: 2 });
    renderBanner();
    await screen.findByText("Old text");

    activeAnnouncements.mockResolvedValue([
      announcement({ id: "a-1", title: "Updated text", version: 2 }),
    ]);
    await userEvent.click(screen.getByTestId("announcement-dismiss-a-1"));

    expect(await screen.findByText("Updated text")).toBeInTheDocument();
    expect(screen.queryByText("Old text")).not.toBeInTheDocument();
    expect(dismissAnnouncement).toHaveBeenCalledWith("a-1", 1);
  });

  it("keeps a server-dismissed announcement hidden after a language switch", async () => {
    activeAnnouncements.mockResolvedValueOnce([
      announcement({ id: "a-1", title: "English" }),
    ]);
    dismissAnnouncement.mockResolvedValue({ dismissed: true, version: 1 });
    renderBanner();
    await screen.findByText("English");
    await userEvent.click(screen.getByTestId("announcement-dismiss-a-1"));

    // The server does not return a dismissed announcement for any language.
    activeAnnouncements.mockResolvedValue([]);
    await act(async () => {
      await defaultI18n.changeLanguage("ru");
    });
    await waitFor(() => expect(activeAnnouncements).toHaveBeenCalledWith("ru"));
    expect(screen.queryByText("Русский")).not.toBeInTheDocument();
  });
});
